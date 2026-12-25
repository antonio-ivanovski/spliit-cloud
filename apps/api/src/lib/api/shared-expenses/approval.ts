import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import { GroupType, prisma } from '@spliit/db'
import type { BalanceExpense, Expense } from '@spliit/domain'

import { toIsoDate } from '../../expense-conversion'
import { CREATE_OPERATIONS } from '../idempotency'
import {
  friendPairKey,
  loadPendingFriendLedgerForGroup,
  loadSharedParticipantAccounts,
  type SharedExpenseClient,
} from './access'
import {
  convertSharedExpenseObligationAmount,
  getExpenseObligationsInOriginalCurrency,
  mergeSharedExpenseFxSnapshotsForPersistence,
  normalizeSharedExpenseCurrency,
  sameSharedExpenseCurrency,
  sharedExpenseCurrencyKey,
  type SharedExpenseCurrency,
  type SharedExpenseFxManualRate,
  type SharedExpenseFxSnapshot,
  type SharedExpenseFxSource,
  type StoredSharedExpenseFxSnapshots,
} from './fx'
import { previewSharedExpenseFxForAccount } from './preview-fx'
import { getSharedExpenseDetails } from './queries'

type SharedExpenseDetails = Awaited<ReturnType<typeof getSharedExpenseDetails>>

export const sharedExpenseApprovalCurrencySchema = z.object({
  currency: z.string().min(1),
  currencyCode: z.string().min(1).nullable(),
})

export const sharedExpenseApprovalFxSnapshotSchema = z.object({
  from: sharedExpenseApprovalCurrencySchema,
  to: sharedExpenseApprovalCurrencySchema,
  rate: z.number().finite().positive(),
  source: z.enum(['EXCHANGE', 'CUSTOM']),
  lookupDate: z.string().min(1),
  asOfDate: z.string().min(1),
  expenseDate: z.string().min(1).optional(),
  providerSources: z
    .array(
      z.object({
        provider: z.enum(['frankfurter', 'coinbase', 'fixed']),
        base: z.string(),
        target: z.string(),
        inverted: z.boolean().optional(),
      }),
    )
    .optional(),
  via: z.array(z.string()).optional(),
})

export const sharedExpenseApprovalFxLegSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  amount: z.number().int().positive(),
  convertedAmount: z.number().int().nonnegative(),
  destination: sharedExpenseApprovalCurrencySchema.nullable(),
  snapshot: sharedExpenseApprovalFxSnapshotSchema.nullable(),
})

export const sharedExpenseApprovalFxSchema = z.object({
  lookupDate: z.string().min(1),
  originalCurrency: sharedExpenseApprovalCurrencySchema,
  legs: z.array(sharedExpenseApprovalFxLegSchema),
  snapshots: z.array(sharedExpenseApprovalFxSnapshotSchema),
})

export const sharedExpenseApprovalPlanSchema = z.object({
  participantFingerprint: z.string().min(1),
  fx: sharedExpenseApprovalFxSchema,
})

export type SharedExpenseApprovalFx = z.infer<
  typeof sharedExpenseApprovalFxSchema
>
export type SharedExpenseApprovalPlan = z.infer<
  typeof sharedExpenseApprovalPlanSchema
>

type SharedExpenseApprovalSnapshot = z.infer<
  typeof sharedExpenseApprovalFxSnapshotSchema
>

type SharedExpenseApprovalParticipantState = {
  id: string
  accountId: string | null
  pending: boolean
  removed: boolean
}

/**
 * Stable identity of the shared-expense participant state and ledger currency
 * that the FX approval was computed against. Ordering and display-only fields
 * are excluded so unrelated updates do not invalidate an approval.
 */
export function sharedExpenseParticipantFingerprint(args: {
  id: string
  ledgerId: string
  currency: string
  currencyCode: string | null
  participants: readonly SharedExpenseApprovalParticipantState[]
}): string {
  const participants = args.participants
    .map((participant) => ({
      id: participant.id,
      accountId: participant.accountId ?? null,
      pending: participant.pending,
      removed: participant.removed,
    }))
    .sort((left, right) => left.id.localeCompare(right.id))

  const payload = {
    v: 1,
    sharedExpenseId: args.id,
    ledgerId: args.ledgerId,
    currency: args.currency,
    currencyCode: args.currencyCode ?? null,
    participants,
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

function candidateBalanceExpense(expense: Expense): BalanceExpense {
  return {
    amount: expense.amount,
    splitMode: expense.splitMode,
    paidBySplitMode: expense.paidBySplitMode,
    paidByList: expense.paidByList.map((row) => ({
      shares: row.shares,
      participant: { id: row.participant },
    })),
    paidFor: expense.paidFor.map((row) => ({
      shares: row.shares,
      participant: { id: row.participant },
    })),
    items: (expense.items ?? []).map((item) => ({
      amount: item.amount,
      splitMode: item.splitMode,
      paidFor: item.paidFor.map((row) => ({
        participant: row.participant,
        shares: row.shares,
      })),
    })),
    itemizedRemainder: expense.itemizedRemainder
      ? {
          splitMode: expense.itemizedRemainder.splitMode,
          allocationMode: expense.itemizedRemainder.allocationMode,
          paidFor: expense.itemizedRemainder.paidFor.map((row) => ({
            participant: row.participant,
            shares: row.shares,
          })),
        }
      : null,
  }
}

function normalizeCurrency(currency: {
  currency: string
  currencyCode?: string | null
}): SharedExpenseCurrency {
  return {
    currency: currency.currency,
    currencyCode: currency.currencyCode ?? null,
  }
}

function normalizeSnapshot(
  snapshot: SharedExpenseApprovalSnapshot | SharedExpenseFxSnapshot,
): SharedExpenseApprovalSnapshot {
  return {
    from: normalizeCurrency(snapshot.from),
    to: normalizeCurrency(snapshot.to),
    rate: snapshot.rate,
    source: snapshot.source,
    lookupDate: snapshot.lookupDate,
    asOfDate: snapshot.asOfDate,
    ...(snapshot.expenseDate ? { expenseDate: snapshot.expenseDate } : {}),
    ...(snapshot.providerSources
      ? {
          providerSources: snapshot.providerSources.map((source) => ({
            ...source,
          })),
        }
      : {}),
    ...(snapshot.via ? { via: [...snapshot.via] } : {}),
  }
}

function normalizeFxPreview(preview: {
  lookupDate: string
  originalCurrency: { currency: string; currencyCode?: string | null }
  legs: ReadonlyArray<{
    from: string
    to: string
    amount: number
    convertedAmount: number
    destination: {
      currency: string
      currencyCode?: string | null
    } | null
    snapshot: SharedExpenseFxSnapshot | null
  }>
  snapshots: readonly SharedExpenseFxSnapshot[]
}): SharedExpenseApprovalFx {
  return {
    lookupDate: preview.lookupDate,
    originalCurrency: normalizeCurrency(preview.originalCurrency),
    legs: preview.legs.map((leg) => ({
      from: leg.from,
      to: leg.to,
      amount: leg.amount,
      convertedAmount: leg.convertedAmount,
      destination: leg.destination ? normalizeCurrency(leg.destination) : null,
      snapshot: leg.snapshot ? normalizeSnapshot(leg.snapshot) : null,
    })),
    snapshots: preview.snapshots.map(normalizeSnapshot),
  }
}

function manualRatesFromSnapshots(
  snapshots: ReadonlyArray<{
    to: { currency: string; currencyCode?: string | null }
    rate: number
    source: SharedExpenseFxSource
  }>,
): SharedExpenseFxManualRate[] | undefined {
  const manual = snapshots
    .filter((snapshot) => snapshot.source === 'CUSTOM')
    .map((snapshot) => ({
      destination: normalizeCurrency(snapshot.to),
      rate: snapshot.rate,
    }))
  return manual.length > 0 ? manual : undefined
}

/**
 * Authorized FX approval plan for a create/update draft preview. Uses the
 * account-scoped preview helper so participants and destination ledgers are
 * validated against the real shared expense before prices are shown.
 */
export async function previewSharedExpenseApproval(args: {
  accountId: string
  sharedExpenseId: string
  shared: SharedExpenseDetails['sharedExpense']
  expense: Expense
  manualRates?: readonly SharedExpenseFxManualRate[]
}): Promise<SharedExpenseApprovalPlan> {
  const obligations = getExpenseObligationsInOriginalCurrency(
    candidateBalanceExpense(args.expense),
  )
  const preview = await previewSharedExpenseFxForAccount({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
    expenseDate: args.expense.expenseDate,
    originalCurrency: normalizeSharedExpenseCurrency({
      currency: args.shared.currency,
      currencyCode: args.shared.currencyCode ?? null,
    }),
    obligations: obligations.map((leg) => ({
      from: leg.from,
      to: leg.to,
      amount: leg.amount,
    })),
    ...(args.manualRates
      ? {
          manualRates: args.manualRates.map((manual) => ({
            destination: {
              currency: manual.destination.currency,
              currencyCode: manual.destination.currencyCode ?? null,
            },
            rate: manual.rate,
          })),
        }
      : {}),
  })
  return sharedExpenseApprovalPlanSchema.parse({
    participantFingerprint: sharedExpenseParticipantFingerprint({
      id: args.shared.id,
      ledgerId: args.shared.ledgerId,
      currency: args.shared.currency,
      currencyCode: args.shared.currencyCode ?? null,
      participants: args.shared.participants.map((participant) => ({
        id: participant.id,
        accountId: participant.accountId,
        pending: participant.pending,
        removed: participant.removed,
      })),
    }),
    fx: normalizeFxPreview(preview),
  })
}

export function manualRatesFromSharedExpenseApproval(
  approval: SharedExpenseApprovalPlan,
): SharedExpenseFxManualRate[] | undefined {
  return manualRatesFromSnapshots(approval.fx.snapshots)
}

export function requireSharedExpenseApproval(claims: {
  approval?: unknown
}): SharedExpenseApprovalPlan {
  if (!claims.approval) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'This preview is missing its FX and participant approval details. Ask for a fresh preview.',
    })
  }
  return sharedExpenseApprovalPlanSchema.parse(claims.approval)
}

function approvalConflict(reason: string): TRPCError {
  return new TRPCError({
    code: 'CONFLICT',
    message: `This shared expense preview is stale because ${reason}. Ask for a fresh preview.`,
  })
}

type LiveApprovalParticipant = {
  ledgerParticipantId: string
  accountId: string | null
  removedAt: Date | null
  pendingFriendGroupId?: string | null
}

type LiveParticipantSide =
  | { kind: 'active'; accountId: string }
  | { kind: 'pending'; pendingFriendGroupId: string; accountId: string | null }
  | { kind: 'none' }

function liveParticipantSide(
  participant: LiveApprovalParticipant,
): LiveParticipantSide {
  const pendingFriendGroupId = participant.pendingFriendGroupId ?? null
  if (pendingFriendGroupId != null) {
    return {
      kind: 'pending',
      pendingFriendGroupId,
      accountId: participant.accountId,
    }
  }
  if (participant.accountId != null) {
    return { kind: 'active', accountId: participant.accountId }
  }
  return { kind: 'none' }
}

function sameNullableCurrency(
  left: SharedExpenseCurrency | null,
  right: { currency: string; currencyCode?: string | null } | null,
): boolean {
  if (left == null || right == null) return left == null && right == null
  return sameSharedExpenseCurrency(left, normalizeCurrency(right))
}

function findApprovalSnapshot(
  snapshots: readonly SharedExpenseApprovalSnapshot[],
  destination: SharedExpenseCurrency,
): SharedExpenseApprovalSnapshot | null {
  const key = sharedExpenseCurrencyKey(destination)
  for (const snapshot of snapshots) {
    if (
      sharedExpenseCurrencyKey(snapshot.to) === key &&
      sameSharedExpenseCurrency(snapshot.to, destination)
    ) {
      return snapshot
    }
  }
  return null
}

/**
 * Validates a sealed approval against the live shared-expense participant state
 * and destination pair ledgers without calling any FX provider. Returns the
 * approved snapshots formatted for storage after `expenseDate` metadata is
 * restored. Must be called inside the write transaction after the shared
 * expense row is locked.
 */
export async function validateSharedExpenseApprovalLive(args: {
  client: SharedExpenseClient
  sharedExpense: {
    id: string
    ledgerId: string
    currency: string
    currencyCode: string | null
  }
  participants: readonly LiveApprovalParticipant[]
  expected: SharedExpenseApprovalPlan
  expense: Expense
  /** Stored `fxSnapshots` JSON value, retained for retired destinations. */
  existingFxSnapshots: unknown
}): Promise<{ storedSnapshots: StoredSharedExpenseFxSnapshots }> {
  const expected = sharedExpenseApprovalPlanSchema.parse(args.expected)
  const sharedLedger = normalizeSharedExpenseCurrency({
    currency: args.sharedExpense.currency,
    currencyCode: args.sharedExpense.currencyCode,
  })
  const currentFingerprint = sharedExpenseParticipantFingerprint({
    id: args.sharedExpense.id,
    ledgerId: args.sharedExpense.ledgerId,
    currency: args.sharedExpense.currency,
    currencyCode: args.sharedExpense.currencyCode,
    participants: args.participants.map((participant) => ({
      id: participant.ledgerParticipantId,
      accountId: participant.accountId,
      pending:
        participant.accountId == null &&
        participant.pendingFriendGroupId != null &&
        participant.removedAt == null,
      removed: participant.removedAt != null,
    })),
  })
  if (currentFingerprint !== expected.participantFingerprint) {
    throw approvalConflict('participants changed')
  }

  const originalCurrency = normalizeCurrency(expected.fx.originalCurrency)
  if (!sameSharedExpenseCurrency(originalCurrency, sharedLedger)) {
    throw approvalConflict('the shared ledger currency changed')
  }

  const obligations = getExpenseObligationsInOriginalCurrency(
    candidateBalanceExpense(args.expense),
  )
  if (obligations.length !== expected.fx.legs.length) {
    throw approvalConflict('the expense obligations changed')
  }
  for (let index = 0; index < obligations.length; index++) {
    const obligation = obligations[index]!
    const approved = expected.fx.legs[index]!
    if (
      approved.from !== obligation.from ||
      approved.to !== obligation.to ||
      approved.amount !== obligation.amount
    ) {
      throw approvalConflict('the expense obligations changed')
    }
  }

  const participantById = new Map(
    args.participants.map((participant) => [
      participant.ledgerParticipantId,
      participant,
    ]),
  )
  for (const leg of obligations) {
    for (const participantId of [leg.from, leg.to]) {
      const participant = participantById.get(participantId)
      if (!participant || participant.removedAt != null) {
        throw approvalConflict(
          'an approved obligation references a removed participant',
        )
      }
    }
  }

  const activePairKeys = new Set<string>()
  const pendingGroupIds = new Set<string>()
  for (const leg of obligations) {
    const fromSide = liveParticipantSide(participantById.get(leg.from)!)
    const toSide = liveParticipantSide(participantById.get(leg.to)!)
    if (fromSide.kind === 'active' && toSide.kind === 'active') {
      if (fromSide.accountId !== toSide.accountId) {
        activePairKeys.add(friendPairKey(fromSide.accountId, toSide.accountId))
      }
    } else if (fromSide.kind === 'pending' && toSide.kind === 'active') {
      pendingGroupIds.add(fromSide.pendingFriendGroupId)
    } else if (fromSide.kind === 'active' && toSide.kind === 'pending') {
      pendingGroupIds.add(toSide.pendingFriendGroupId)
    }
  }

  const pairCurrencyByKey = new Map<string, SharedExpenseCurrency>()
  if (activePairKeys.size > 0) {
    const groups = await args.client.group.findMany({
      where: {
        groupType: GroupType.FRIEND,
        friendPairKey: { in: [...activePairKeys] },
      },
      select: {
        friendPairKey: true,
        ledger: { select: { currency: true, currencyCode: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    for (const group of groups) {
      if (!group.friendPairKey || pairCurrencyByKey.has(group.friendPairKey)) {
        continue
      }
      pairCurrencyByKey.set(
        group.friendPairKey,
        normalizeSharedExpenseCurrency(group.ledger),
      )
    }
  }

  const pendingGroupById = new Map<
    string,
    Awaited<ReturnType<typeof loadPendingFriendLedgerForGroup>>
  >()
  for (const pendingGroupId of pendingGroupIds) {
    pendingGroupById.set(
      pendingGroupId,
      await loadPendingFriendLedgerForGroup(args.client, pendingGroupId),
    )
  }

  const referencedSnapshotKeys = new Set<string>()
  const liveDestinations = new Map<string, SharedExpenseCurrency>()
  liveDestinations.set(sharedExpenseCurrencyKey(sharedLedger), sharedLedger)
  for (let index = 0; index < obligations.length; index++) {
    const obligation = obligations[index]!
    const approved = expected.fx.legs[index]!
    const fromSide = liveParticipantSide(participantById.get(obligation.from)!)
    const toSide = liveParticipantSide(participantById.get(obligation.to)!)
    let destination: SharedExpenseCurrency | null = null
    if (fromSide.kind === 'active' && toSide.kind === 'active') {
      if (fromSide.accountId !== toSide.accountId) {
        destination =
          pairCurrencyByKey.get(
            friendPairKey(fromSide.accountId, toSide.accountId),
          ) ?? sharedLedger
      }
    } else if (fromSide.kind === 'pending' && toSide.kind === 'active') {
      const pendingGroup = pendingGroupById.get(fromSide.pendingFriendGroupId)
      if (pendingGroup?.inviterAccountId === toSide.accountId) {
        destination = normalizeSharedExpenseCurrency(pendingGroup.ledger)
      }
    } else if (fromSide.kind === 'active' && toSide.kind === 'pending') {
      const pendingGroup = pendingGroupById.get(toSide.pendingFriendGroupId)
      if (pendingGroup?.inviterAccountId === fromSide.accountId) {
        destination = normalizeSharedExpenseCurrency(pendingGroup.ledger)
      }
    }

    if (!sameNullableCurrency(destination, approved.destination)) {
      throw approvalConflict('the FX destination ledgers changed')
    }
    if (destination != null) {
      liveDestinations.set(sharedExpenseCurrencyKey(destination), destination)
    }
    if (
      destination == null ||
      sameSharedExpenseCurrency(originalCurrency, destination)
    ) {
      if (approved.snapshot != null) {
        throw approvalConflict('an identity FX leg unexpectedly has a rate')
      }
      if (approved.convertedAmount !== obligation.amount) {
        throw approvalConflict('the approved FX conversion is not identity')
      }
      continue
    }

    const snapshot = findApprovalSnapshot(expected.fx.snapshots, destination)
    if (
      !snapshot ||
      !sameSharedExpenseCurrency(snapshot.from, originalCurrency) ||
      !sameSharedExpenseCurrency(snapshot.to, destination) ||
      approved.snapshot == null ||
      !isDeepStrictEqual(
        normalizeSnapshot(approved.snapshot),
        normalizeSnapshot(snapshot),
      )
    ) {
      throw approvalConflict(
        'the approved FX rate snapshot is missing or mismatched',
      )
    }
    let convertedAmount: number
    try {
      convertedAmount = convertSharedExpenseObligationAmount({
        amount: obligation.amount,
        from: originalCurrency,
        to: destination,
        snapshot,
      })
    } catch {
      throw approvalConflict('the approved FX conversion is invalid')
    }
    if (convertedAmount !== approved.convertedAmount) {
      throw approvalConflict('the approved converted cost changed')
    }
    referencedSnapshotKeys.add(sharedExpenseCurrencyKey(destination))
  }

  for (const snapshot of expected.fx.snapshots) {
    if (!referencedSnapshotKeys.has(sharedExpenseCurrencyKey(snapshot.to))) {
      throw approvalConflict('the approval contains an unused FX snapshot')
    }
  }

  const expenseDateIso = toIsoDate(args.expense.expenseDate)
  const snapshotsForStorage = expected.fx.snapshots.map((snapshot) => ({
    ...normalizeSnapshot(snapshot),
    ...(!snapshot.expenseDate && snapshot.lookupDate !== expenseDateIso
      ? { expenseDate: expenseDateIso }
      : {}),
  }))
  try {
    return {
      storedSnapshots: mergeSharedExpenseFxSnapshotsForPersistence({
        existingSnapshots: args.existingFxSnapshots,
        liveDestinations: [...liveDestinations.values()],
        resolvedSnapshots: snapshotsForStorage as SharedExpenseFxSnapshot[],
      }),
    }
  } catch {
    throw approvalConflict('the approved FX snapshot is invalid')
  }
}

/**
 * Router-side confirm revalidation: ensures the caller can still edit, then
 * validates the sealed participant/FX plan against live destinations using the
 * same lock-free helper the mutation calls inside its transaction. No FX
 * provider request is made here.
 */
export async function assertSharedExpenseApprovalCurrent(args: {
  accountId: string
  sharedExpenseId: string
  expected: SharedExpenseApprovalPlan
  expense: Expense
}): Promise<{
  manualRates: SharedExpenseFxManualRate[] | undefined
}> {
  const expected = sharedExpenseApprovalPlanSchema.parse(args.expected)
  const details = await getSharedExpenseDetails({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
  })
  if (!details.sharedExpense.canEdit) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You cannot edit this shared expense',
    })
  }
  const participants = await loadSharedParticipantAccounts(
    prisma,
    args.sharedExpenseId,
  )
  await validateSharedExpenseApprovalLive({
    client: prisma,
    sharedExpense: {
      id: details.sharedExpense.id,
      ledgerId: details.sharedExpense.ledgerId,
      currency: details.sharedExpense.currency,
      currencyCode: details.sharedExpense.currencyCode ?? null,
    },
    participants,
    expected,
    expense: args.expense,
    existingFxSnapshots: details.sharedExpense.fxSnapshots,
  })
  return {
    manualRates: manualRatesFromSharedExpenseApproval(expected),
  }
}

/**
 * True once the create request has committed. Confirmations must replay the
 * same stored creation instead of revalidating against the now-published shared
 * expense.
 */
export async function isSharedExpenseCreateRequestCompleted(args: {
  accountId: string
  requestId: string
}): Promise<boolean> {
  const existing = await prisma.idempotencyRequest.findUnique({
    where: {
      accountId_operation_requestId: {
        accountId: args.accountId,
        operation: CREATE_OPERATIONS.sharedExpense,
        requestId: args.requestId,
      },
    },
    select: { completedAt: true, result: true },
  })
  return existing?.completedAt != null && existing.result != null
}
