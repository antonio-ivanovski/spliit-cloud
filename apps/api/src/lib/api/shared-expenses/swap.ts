import { TRPCError } from '@trpc/server'

import {
  GroupInvitationStatus,
  GroupMemberStatus,
  GroupType,
  prisma,
  type Prisma,
} from '@spliit/db'
import {
  pairModeFor,
  type SuggestedSettlement,
  type SwapExpenseInput,
  type SwapRateModes,
} from '@spliit/domain'

import {
  exchangeLookupDateForExpenseDate,
  toIsoDate,
} from '../../expense-conversion'
import {
  balanceExpenseSelect,
  type BalanceExpenseRow,
} from '../selects/balance-expense'
import type { SharedExpenseClient } from './access'
import {
  getSharedExpenseObligationsInOriginalCurrency,
  normalizeSharedExpenseCurrency,
  parseSharedExpenseFxSnapshots,
  sameSharedExpenseCurrency,
  serializeSharedExpenseFxSnapshots,
  sharedExpenseCurrencyKey,
  tryConvertSharedExpenseObligationAmount,
  type SharedExpenseCurrency,
  type SharedExpenseFxSnapshot,
  type SharedExpenseFxSource,
  type StoredSharedExpenseFxSnapshots,
} from './fx'

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

const swapExpenseSelect = {
  ...balanceExpenseSelect,
  version: true,
} satisfies Prisma.ExpenseSelect

type SharedSwapExpenseRow = BalanceExpenseRow & { version: number }

type SharedSwapRow = {
  id: string
  updatedAt: Date
  ledger: { currency: string; currencyCode: string | null }
  fxSnapshots?: unknown
  participants: Array<{
    ledgerParticipantId: string
    accountId: string | null
    removedAt: Date | null
    pendingFriendGroupId?: string | null
  }>
  expense: SharedSwapExpenseRow | null
}

const sharedSwapRowSelect = {
  id: true,
  updatedAt: true,
  ledger: { select: { currency: true, currencyCode: true } },
  fxSnapshots: true,
  participants: {
    select: {
      ledgerParticipantId: true,
      accountId: true,
      removedAt: true,
      pendingFriendGroupId: true,
    },
  },
  expense: { select: swapExpenseSelect },
} satisfies Prisma.SharedExpenseSelect

/**
 * One shared expense that currently projects a nonzero obligation onto a friend
 * ledger's old currency, captured for swap planning and in-transaction
 * revalidation.
 */
export type FriendLedgerSharedProjection = {
  sharedExpenseId: string
  expenseId: string
  expenseVersion: number
  expenseDate: Date
  updatedAtMs: number
  originalCurrency: SharedExpenseCurrency
  sharedLedgerCurrency: SharedExpenseCurrency
  snapshots: SharedExpenseFxSnapshot[]
  /** Pair-matching obligations in the shared expense's original currency. */
  matchingObligations: SuggestedSettlement[]
  /** Existing snapshot to the old friend-ledger currency (null = identity). */
  oldSnapshot: SharedExpenseFxSnapshot | null
  /** False when the current destination cannot project and is currently skipped. */
  oldProjectionValid: boolean
  fingerprint: string
}

export type FriendLedgerSharedSwapState = {
  groupId: string
  oldLedger: SharedExpenseCurrency
  projections: FriendLedgerSharedProjection[]
}

function findSnapshotForCurrencies(
  snapshots: readonly SharedExpenseFxSnapshot[],
  from: SharedExpenseCurrency,
  to: SharedExpenseCurrency,
): SharedExpenseFxSnapshot | null {
  for (const snapshot of snapshots) {
    if (
      sameSharedExpenseCurrency(snapshot.from, from) &&
      sameSharedExpenseCurrency(snapshot.to, to)
    ) {
      return snapshot
    }
  }
  return null
}

function matchingActivePairLegs(args: {
  obligations: readonly SuggestedSettlement[]
  participants: SharedSwapRow['participants']
  accountA: string
  accountB: string
}): SuggestedSettlement[] {
  const accountByParticipant = new Map<string, string>()
  for (const participant of args.participants) {
    if (participant.removedAt != null || participant.accountId == null) continue
    if ((participant.pendingFriendGroupId ?? null) != null) continue
    accountByParticipant.set(
      participant.ledgerParticipantId,
      participant.accountId,
    )
  }
  const accounts = new Set(accountByParticipant.values())
  if (!accounts.has(args.accountA) || !accounts.has(args.accountB)) return []
  return args.obligations.filter((leg) => {
    if (leg.amount === 0) return false
    const from = accountByParticipant.get(leg.from)
    const to = accountByParticipant.get(leg.to)
    if (!from || !to || from === to) return false
    return (
      (from === args.accountA && to === args.accountB) ||
      (from === args.accountB && to === args.accountA)
    )
  })
}

function matchingPendingPairLegs(args: {
  obligations: readonly SuggestedSettlement[]
  participants: SharedSwapRow['participants']
  pendingGroupId: string
  inviterAccountId: string
}): SuggestedSettlement[] {
  const activeAccountByParticipant = new Map<string, string>()
  const pendingParticipants: string[] = []
  for (const participant of args.participants) {
    if (participant.removedAt != null) continue
    const pendingGroupId = participant.pendingFriendGroupId ?? null
    if (pendingGroupId === args.pendingGroupId) {
      pendingParticipants.push(participant.ledgerParticipantId)
      continue
    }
    if (pendingGroupId != null || participant.accountId == null) continue
    activeAccountByParticipant.set(
      participant.ledgerParticipantId,
      participant.accountId,
    )
  }
  const inviterSharedParticipantId = [
    ...activeAccountByParticipant.entries(),
  ].find(([, accountId]) => accountId === args.inviterAccountId)?.[0]
  if (!inviterSharedParticipantId) return []
  if (pendingParticipants.length !== 1) return []
  const pendingSharedParticipantId = pendingParticipants[0]!
  return args.obligations.filter((leg) => {
    if (leg.amount === 0) return false
    return (
      (leg.from === inviterSharedParticipantId &&
        leg.to === pendingSharedParticipantId) ||
      (leg.from === pendingSharedParticipantId &&
        leg.to === inviterSharedParticipantId)
    )
  })
}

function projectionFingerprint(args: {
  row: SharedSwapRow
  expense: SharedSwapExpenseRow
  originalCurrency: SharedExpenseCurrency
  sharedLedgerCurrency: SharedExpenseCurrency
  oldLedger: SharedExpenseCurrency
  snapshots: SharedExpenseFxSnapshot[]
  matchingObligations: SuggestedSettlement[]
}): string {
  return JSON.stringify({
    updatedAt: args.row.updatedAt.getTime(),
    version: args.expense.version,
    expenseId: args.expense.id,
    original: sharedExpenseCurrencyKey(args.originalCurrency),
    sharedLedger: sharedExpenseCurrencyKey(args.sharedLedgerCurrency),
    oldLedger: sharedExpenseCurrencyKey(args.oldLedger),
    snapshots: serializeSharedExpenseFxSnapshots(args.snapshots),
    legs: args.matchingObligations.map((leg) => ({
      from: leg.from,
      to: leg.to,
      amount: leg.amount,
    })),
  })
}

/**
 * Load every shared expense currently projecting a nonzero obligation onto a
 * friend ledger's active pair or pending inviter-to-pending group. Used by the
 * swap preview/execute paths to redenominate shared projections explicitly.
 */
export async function loadFriendLedgerSharedSwapState(args: {
  client?: SharedExpenseClient
  groupId: string
}): Promise<FriendLedgerSharedSwapState | null> {
  const client = args.client ?? prisma
  const group = await client.group.findUnique({
    where: { id: args.groupId },
    select: {
      id: true,
      groupType: true,
      friendPairKey: true,
      ledger: { select: { currency: true, currencyCode: true } },
      members: {
        where: { status: GroupMemberStatus.ACTIVE },
        select: {
          accountId: true,
          ledgerParticipant: { select: { id: true } },
        },
        orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
      },
      invitations: {
        where: {
          status: GroupInvitationStatus.PENDING,
          ledgerParticipantId: { not: null },
        },
        select: { ledgerParticipantId: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    },
  })
  if (!group || group.groupType !== GroupType.FRIEND) return null
  const oldLedger = normalizeSharedExpenseCurrency(group.ledger)
  const members = group.members.filter(
    (
      member,
    ): member is {
      accountId: string
      ledgerParticipant: { id: string }
    } => member.ledgerParticipant != null,
  )

  let mode: 'active' | 'pending' | null = null
  let memberA: string | null = null
  let memberB: string | null = null
  let inviterAccountId: string | null = null
  if (members.length === 2 && members[0]!.accountId !== members[1]!.accountId) {
    mode = 'active'
    memberA = members[0]!.accountId
    memberB = members[1]!.accountId
  } else if (
    members.length === 1 &&
    (group.friendPairKey ?? null) == null &&
    (group.invitations ?? []).some(
      (invitation) => invitation.ledgerParticipantId != null,
    )
  ) {
    mode = 'pending'
    inviterAccountId = members[0]!.accountId
  }
  if (!mode) return { groupId: group.id, oldLedger, projections: [] }

  const membersWhere =
    mode === 'active'
      ? {
          AND: [
            {
              participants: {
                some: { accountId: memberA!, removedAt: null },
              },
            },
            {
              participants: {
                some: { accountId: memberB!, removedAt: null },
              },
            },
          ],
        }
      : {
          AND: [
            {
              participants: {
                some: { accountId: inviterAccountId!, removedAt: null },
              },
            },
            {
              participants: {
                some: {
                  pendingFriendGroupId: group.id,
                  removedAt: null,
                },
              },
            },
          ],
        }
  const rows = (await client.sharedExpense.findMany({
    where: {
      expenseId: { not: null },
      ...membersWhere,
    },
    select: sharedSwapRowSelect,
  })) as unknown as SharedSwapRow[]

  const projections: FriendLedgerSharedProjection[] = []
  for (const row of rows) {
    if (!row.expense) continue
    const snapshots = parseSharedExpenseFxSnapshots(row.fxSnapshots)
    const sharedLedgerCurrency = normalizeSharedExpenseCurrency(row.ledger)
    const { originalCurrency, obligations } =
      getSharedExpenseObligationsInOriginalCurrency(
        row.expense,
        sharedLedgerCurrency,
      )
    const matchingObligations =
      mode === 'active'
        ? matchingActivePairLegs({
            obligations,
            participants: row.participants,
            accountA: memberA!,
            accountB: memberB!,
          })
        : matchingPendingPairLegs({
            obligations,
            participants: row.participants,
            pendingGroupId: group.id,
            inviterAccountId: inviterAccountId!,
          })
    if (matchingObligations.length === 0) continue

    const oldSnapshot = sameSharedExpenseCurrency(originalCurrency, oldLedger)
      ? null
      : findSnapshotForCurrencies(snapshots, originalCurrency, oldLedger)
    const oldProjectionValid = matchingObligations.every((leg) => {
      const converted = tryConvertSharedExpenseObligationAmount({
        amount: leg.amount,
        from: originalCurrency,
        to: oldLedger,
        snapshot: oldSnapshot,
      })
      return converted != null && converted !== 0
    })
    projections.push({
      sharedExpenseId: row.id,
      expenseId: row.expense.id,
      expenseVersion: row.expense.version,
      expenseDate: row.expense.expenseDate,
      updatedAtMs: row.updatedAt.getTime(),
      originalCurrency,
      sharedLedgerCurrency,
      snapshots,
      matchingObligations,
      oldSnapshot,
      oldProjectionValid,
      fingerprint: projectionFingerprint({
        row,
        expense: row.expense,
        originalCurrency,
        sharedLedgerCurrency,
        oldLedger,
        snapshots,
        matchingObligations,
      }),
    })
  }
  return { groupId: group.id, oldLedger, projections }
}

export const SHARED_SWAP_INPUT_PREFIX = 'shared-swap:'

export function sharedSwapInputId(sharedExpenseId: string): string {
  return `${SHARED_SWAP_INPUT_PREFIX}${sharedExpenseId}`
}

export type FriendSharedSwapProjectionPlan = {
  projection: FriendLedgerSharedProjection
  targetIsOriginal: boolean
  existingTargetSnapshot: SharedExpenseFxSnapshot | null
  needsTargetSnapshot: boolean
}

export type FriendSharedSwapRatePlan = {
  projections: FriendSharedSwapProjectionPlan[]
  /**
   * Zero-amount pseudo rows fed into `planSwapPreviewEffect` so the swap's
   * per-pair modes resolve O→N rates for every derived shared snapshot.
   */
  rateInputs: SwapExpenseInput[]
}

/**
 * Decide which shared projections need a newly frozen C→N snapshot. Existing
 * historical snapshots for the target currency are preserved and reused; a
 * projection whose old destination could not project but would become
 * projectable after the swap is rejected instead of silently changing
 * balances.
 */
export function planFriendSharedSwapRedenomination(args: {
  projections: readonly FriendLedgerSharedProjection[]
  targetLedger: SharedExpenseCurrency
}): FriendSharedSwapRatePlan {
  const targetLedger = normalizeSharedExpenseCurrency(args.targetLedger)
  const planned: FriendSharedSwapProjectionPlan[] = []
  const rateInputs: SwapExpenseInput[] = []
  for (const projection of args.projections) {
    const targetIsOriginal = sameSharedExpenseCurrency(
      projection.originalCurrency,
      targetLedger,
    )
    const existingTargetSnapshot = targetIsOriginal
      ? null
      : findSnapshotForCurrencies(
          projection.snapshots,
          projection.originalCurrency,
          targetLedger,
        )
    if (!projection.oldProjectionValid) {
      if (targetIsOriginal || existingTargetSnapshot) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message:
            'A shared expense is missing a frozen FX snapshot for the current friend-ledger currency and cannot be swapped safely',
        })
      }
      planned.push({
        projection,
        targetIsOriginal,
        existingTargetSnapshot: null,
        needsTargetSnapshot: false,
      })
      continue
    }
    const needsTargetSnapshot =
      !targetIsOriginal && existingTargetSnapshot == null
    if (needsTargetSnapshot) {
      rateInputs.push({
        id: sharedSwapInputId(projection.sharedExpenseId),
        expenseDate: toIsoDate(projection.expenseDate),
        amount: 0,
      })
    }
    planned.push({
      projection,
      targetIsOriginal,
      existingTargetSnapshot,
      needsTargetSnapshot,
    })
  }
  return { projections: planned, rateInputs }
}

export type FriendSharedSwapSnapshotPlan = {
  sharedExpenseId: string
  fingerprint: string
  snapshot: SharedExpenseFxSnapshot
  storedSnapshots: StoredSharedExpenseFxSnapshots
}

/**
 * Convert planned O→N swap rates (resolved through the normal swap pipeline)
 * into new frozen C→N snapshots while retaining every old snapshot for history.
 * Existing target-currency snapshots are never overwritten.
 */
export function buildFriendSharedSwapSnapshotPlans(args: {
  ratePlan: FriendSharedSwapRatePlan
  targetLedger: SharedExpenseCurrency
  plannedRowsById: ReadonlyMap<
    string,
    { rateUsed: number | null; rateDate: string | null }
  >
  /**
   * Provenance used when the shared expense is originally in the old ledger
   * currency.
   */
  rateSource: SharedExpenseFxSource
  todayIso?: string
}): FriendSharedSwapSnapshotPlan[] {
  const targetLedger = normalizeSharedExpenseCurrency(args.targetLedger)
  const plans: FriendSharedSwapSnapshotPlan[] = []
  for (const planned of args.ratePlan.projections) {
    if (!planned.needsTargetSnapshot) continue
    const { projection } = planned
    const planId = sharedSwapInputId(projection.sharedExpenseId)
    const row = args.plannedRowsById.get(planId)
    const swapRate = row?.rateUsed
    if (swapRate == null || !Number.isFinite(swapRate) || swapRate <= 0) {
      throw new TRPCError({
        code: 'BAD_GATEWAY',
        message: 'A shared expense is missing a rate for this swap',
      })
    }
    const baseRate = projection.oldSnapshot?.rate ?? 1
    const rate = baseRate * swapRate
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Shared expense redenomination rate is not positive',
      })
    }
    const expenseDateIso = toIsoDate(projection.expenseDate)
    const lookupDate = exchangeLookupDateForExpenseDate(
      expenseDateIso,
      args.todayIso,
    )
    const rateDate = row?.rateDate
    const asOfDate =
      typeof rateDate === 'string' && ISO_DATE_RE.test(rateDate)
        ? rateDate
        : lookupDate
    const snapshot: SharedExpenseFxSnapshot = {
      from: normalizeSharedExpenseCurrency(projection.originalCurrency),
      to: targetLedger,
      rate,
      source: projection.oldSnapshot
        ? projection.oldSnapshot.source
        : args.rateSource,
      lookupDate,
      asOfDate,
      expenseDate: expenseDateIso,
    }
    plans.push({
      sharedExpenseId: projection.sharedExpenseId,
      fingerprint: projection.fingerprint,
      snapshot,
      storedSnapshots: serializeSharedExpenseFxSnapshots([
        ...projection.snapshots,
        snapshot,
      ]),
    })
  }
  return plans
}

/**
 * Resolve the snapshot provenance for an O→N swap rate: a typed fixed override
 * is CUSTOM, while per-date/fixed provider lookups (including statutory
 * fallback) are EXCHANGE.
 */
export function sharedSwapRateSourceForPair(args: {
  modes: SwapRateModes | undefined
  oldCode: string
  newCode: string
}): SharedExpenseFxSource {
  const mode = pairModeFor(args.modes, args.oldCode, args.newCode)
  return mode.mode === 'fixed' && mode.override != null && mode.override > 0
    ? 'CUSTOM'
    : 'EXCHANGE'
}

export function assertFriendSharedSwapStateUnchanged(args: {
  expected: FriendLedgerSharedSwapState
  actual: FriendLedgerSharedSwapState | null
}): void {
  if (!args.actual) {
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'Friend ledger changed while the swap was running; retry the swap',
    })
  }
  const expectedById = new Map(
    args.expected.projections.map((projection) => [
      projection.sharedExpenseId,
      projection.fingerprint,
    ]),
  )
  const sameProjections =
    args.expected.projections.length === args.actual.projections.length &&
    args.actual.projections.every(
      (projection) =>
        expectedById.get(projection.sharedExpenseId) === projection.fingerprint,
    )
  if (
    !sameSharedExpenseCurrency(
      args.expected.oldLedger,
      args.actual.oldLedger,
    ) ||
    !sameProjections
  ) {
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'Shared expenses changed while the currency swap was running; retry the swap',
    })
  }
}
