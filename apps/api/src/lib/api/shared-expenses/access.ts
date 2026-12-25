import { TRPCError } from '@trpc/server'

import {
  GroupInvitationStatus,
  GroupMemberStatus,
  GroupType,
  Prisma,
  prisma,
} from '@spliit/db'
import type { SuggestedSettlement } from '@spliit/domain'

import { createFriendLedger } from '../friends'
import {
  balanceExpenseSelect,
  toBalanceExpense,
  type BalanceExpenseRow,
} from '../selects/balance-expense'
import {
  getExpenseObligationsInOriginalCurrency,
  getSharedExpenseObligationsInOriginalCurrency,
  mergeSharedExpenseFxSnapshotsForPersistence,
  normalizeSharedExpenseCurrency,
  parseSharedExpenseFxSnapshots,
  resolveSharedExpenseFxSnapshots,
  sharedExpenseCurrencyKey,
  type ResolveSharedExpenseFxSnapshotsResult,
  type SharedExpenseCurrency,
  type SharedExpenseFxManualRate,
  type SharedExpenseFxServiceOptions,
  type SharedExpenseFxSnapshot,
  type StoredSharedExpenseFxSnapshots,
} from './fx'

export type TxClient = Prisma.TransactionClient
export type SharedExpenseClient = TxClient | typeof prisma

export const sharedExpenseParticipantSelect = {
  id: true,
  sharedExpenseId: true,
  ledgerParticipantId: true,
  accountId: true,
  removedAt: true,
  pendingFriendGroupId: true,
  createdAt: true,
  ledgerParticipant: {
    select: {
      id: true,
      displayName: true,
      removedAt: true,
    },
  },
  account: {
    select: {
      id: true,
      name: true,
      image: true,
    },
  },
} satisfies Prisma.SharedExpenseParticipantSelect

export type SharedExpenseParticipantRow =
  Prisma.SharedExpenseParticipantGetPayload<{
    select: typeof sharedExpenseParticipantSelect
  }>

export function sharedParticipantDisplay(participant: {
  accountId: string | null
  removedAt: Date | null
  account: { id: string; name: string; image: string | null } | null
  ledgerParticipant: { displayName: string | null }
}) {
  return {
    accountId: participant.accountId,
    name:
      participant.account?.name ||
      participant.ledgerParticipant.displayName ||
      'Deleted member',
    image: participant.account?.image ?? null,
    removed: participant.removedAt != null,
  }
}

export function friendPairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`
}

export async function lockSharedExpense(
  tx: TxClient,
  sharedExpenseId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "SharedExpense" WHERE "id" = ${sharedExpenseId} FOR UPDATE`
}

export type ActiveSharedExpenseAccess = {
  sharedExpense: {
    id: string
    ledgerId: string
    expenseId: string | null
    createdByAccountId: string | null
    ledger: {
      id: string
      currency: string
      currencyCode: string | null
    }
  }
  participant: {
    id: string
    ledgerParticipantId: string
  }
}

/**
 * Resolve a shared expense for an active participant. Non-participants get the
 * same NOT_FOUND as a missing id so access cannot be probed.
 */
export async function requireActiveSharedExpenseAccess(args: {
  sharedExpenseId: string
  accountId: string
  client?: SharedExpenseClient
}): Promise<ActiveSharedExpenseAccess> {
  const client = args.client ?? prisma
  const sharedExpense = await client.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: {
      id: true,
      ledgerId: true,
      expenseId: true,
      createdByAccountId: true,
      ledger: {
        select: { id: true, currency: true, currencyCode: true },
      },
    },
  })
  if (!sharedExpense) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense not found',
    })
  }
  const participant = await client.sharedExpenseParticipant.findFirst({
    where: {
      sharedExpenseId: sharedExpense.id,
      accountId: args.accountId,
      removedAt: null,
    },
    select: { id: true, ledgerParticipantId: true },
  })
  if (!participant) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense not found',
    })
  }
  return { sharedExpense, participant }
}

export async function findActiveFriendGroupForPair(
  client: SharedExpenseClient,
  callerAccountId: string,
  friendAccountId: string,
) {
  if (callerAccountId === friendAccountId) return null
  const pairKey = friendPairKey(callerAccountId, friendAccountId)
  return client.group.findFirst({
    where: {
      groupType: GroupType.FRIEND,
      friendPairKey: pairKey,
      archived: false,
      scheduledDeletionAt: null,
      AND: [
        {
          members: {
            some: {
              accountId: callerAccountId,
              status: GroupMemberStatus.ACTIVE,
            },
          },
        },
        {
          members: {
            some: {
              accountId: friendAccountId,
              status: GroupMemberStatus.ACTIVE,
            },
          },
        },
      ],
    },
    select: {
      id: true,
      ledgerId: true,
      ledger: { select: { id: true, currency: true, currencyCode: true } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
}

export type RequiredPair = {
  key: string
  accountA: string
  accountB: string
}

export type FriendLedgerPairRow = {
  id: string
  ledgerId: string
  archived: boolean
  scheduledDeletionAt: Date | null
  ledger: { currency: string; currencyCode: string | null } | null
  members: Array<{
    accountId: string
    ledgerParticipant: { id: string } | null
  }>
}

async function loadFriendLedgerByPairKey(
  client: SharedExpenseClient,
  pairKey: string,
): Promise<FriendLedgerPairRow | null> {
  return client.group.findFirst({
    where: { groupType: GroupType.FRIEND, friendPairKey: pairKey },
    select: {
      id: true,
      ledgerId: true,
      archived: true,
      scheduledDeletionAt: true,
      ledger: { select: { currency: true, currencyCode: true } },
      members: {
        where: { status: GroupMemberStatus.ACTIVE },
        select: {
          accountId: true,
          ledgerParticipant: { select: { id: true } },
        },
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
}

async function loadFriendLedgerById(
  client: SharedExpenseClient,
  groupId: string,
): Promise<FriendLedgerPairRow | null> {
  return client.group.findUnique({
    where: { id: groupId },
    select: {
      id: true,
      ledgerId: true,
      archived: true,
      scheduledDeletionAt: true,
      ledger: { select: { currency: true, currencyCode: true } },
      members: {
        where: { status: GroupMemberStatus.ACTIVE },
        select: {
          accountId: true,
          ledgerParticipant: { select: { id: true } },
        },
      },
    },
  })
}

function validateFriendLedgerForPair(args: {
  group: FriendLedgerPairRow
  pair: RequiredPair
  currency: string
  currencyCode: string | null
  allowMixedCurrency?: boolean
}): void {
  const { group, pair, currency, currencyCode, allowMixedCurrency } = args
  if (group.archived) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'A required friend ledger is archived and cannot receive shared expenses',
    })
  }
  if (group.scheduledDeletionAt) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'A required friend ledger is pending deletion and cannot receive shared expenses',
    })
  }
  if (!group.ledger) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'A required friend ledger is missing a currency and cannot receive shared expenses',
    })
  }
  if (
    !allowMixedCurrency &&
    (group.ledger.currency !== currency ||
      (group.ledger.currencyCode ?? null) !== (currencyCode ?? null))
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Required friend ledgers must use the shared expense currency',
    })
  }
  const membersByAccount = new Map(
    group.members.map((member) => [member.accountId, member]),
  )
  const a = membersByAccount.get(pair.accountA)
  const b = membersByAccount.get(pair.accountB)
  if (!a?.ledgerParticipant || !b?.ledgerParticipant) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'A required friend ledger is missing an active member and cannot receive shared expenses',
    })
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  )
}

async function lockGroupRows(tx: TxClient, groupIds: string[]): Promise<void> {
  const ids = [...new Set(groupIds)].sort()
  if (ids.length === 0) return
  await tx.$queryRaw`SELECT "id" FROM "Group" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`
}

const RECONCILE_PAIR_SAVEPOINT = 'reconcile_pair_ledger'

/**
 * Ensure every required account pair has a valid FRIEND ledger in the shared
 * expense currency. Existing involved pair ledgers are locked in a
 * deterministic order before validation so concurrent deletion scheduling
 * serializes with reconciliation. Missing pair ledgers are created through the
 * canonical `createFriendLedger` helper inside the same transaction (no
 * FRIEND_ADDED notification); a concurrent unique-constraint race rolls back
 * the attempted creation to a savepoint, reloads the winning ledger, and
 * validates it instead of surfacing a raw Prisma error. Existing invalid
 * ledgers reject instead of being recreated.
 */
export async function reconcileRequiredPairLedgers(args: {
  tx: TxClient
  currency: string
  currencyCode: string | null
  pairs: RequiredPair[]
  /**
   * Mixed-currency mode: existing pair ledgers may keep their own currency
   * (their frozen snapshot converts obligations instead of requiring equality).
   * Missing pair ledgers are still created in `currency`/`currencyCode`.
   * Default false preserves the strict single-currency validation.
   */
  allowMixedCurrency?: boolean
}): Promise<string[]> {
  const { tx, currency, currencyCode, pairs, allowMixedCurrency } = args
  const uniquePairs: RequiredPair[] = []
  const seenPairs = new Set<string>()
  for (const pair of pairs) {
    if (seenPairs.has(pair.key)) continue
    seenPairs.add(pair.key)
    uniquePairs.push(pair)
  }
  if (uniquePairs.length === 0) return []

  const existingGroupIds = new Set<string>()
  for (const pair of uniquePairs) {
    const existing = await tx.group.findFirst({
      where: { groupType: GroupType.FRIEND, friendPairKey: pair.key },
      select: { id: true },
    })
    if (existing) existingGroupIds.add(existing.id)
  }
  await lockGroupRows(tx, [...existingGroupIds])
  const lockedGroupIds = new Set(existingGroupIds)

  const affectedGroupIds = new Set<string>()
  for (const pair of uniquePairs) {
    let group = await loadFriendLedgerByPairKey(tx, pair.key)
    if (!group) {
      let createdGroupId: string | null = null
      let createdNewLedger = false
      await tx.$executeRawUnsafe(`SAVEPOINT ${RECONCILE_PAIR_SAVEPOINT}`)
      try {
        const created = await createFriendLedger(
          {
            callerAccountId: pair.accountA,
            peer: { accountId: pair.accountB },
            currency,
            currencyCode,
          },
          tx,
        )
        await tx.$executeRawUnsafe(
          `RELEASE SAVEPOINT ${RECONCILE_PAIR_SAVEPOINT}`,
        )
        createdGroupId = created.groupId
        createdNewLedger = !created.existed
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error
        await tx.$executeRawUnsafe(
          `ROLLBACK TO SAVEPOINT ${RECONCILE_PAIR_SAVEPOINT}`,
        )
        await tx.$executeRawUnsafe(
          `RELEASE SAVEPOINT ${RECONCILE_PAIR_SAVEPOINT}`,
        )
        group = await loadFriendLedgerByPairKey(tx, pair.key)
        if (!group) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Unable to create a required friend ledger',
          })
        }
      }
      if (!group && createdGroupId) {
        group = await loadFriendLedgerById(tx, createdGroupId)
      }
      if (!group) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Unable to create a required friend ledger',
        })
      }
      // A ledger discovered after locking (e.g. concurrent creator won) must be
      // locked and reloaded before validation so scheduleGroupDeletion cannot
      // slip between validation and reuse.
      if (!createdNewLedger && !lockedGroupIds.has(group.id)) {
        await lockGroupRows(tx, [group.id])
        lockedGroupIds.add(group.id)
        const reloaded = await loadFriendLedgerById(tx, group.id)
        if (!reloaded) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Unable to create a required friend ledger',
          })
        }
        group = reloaded
      }
    } else if (!lockedGroupIds.has(group.id)) {
      await lockGroupRows(tx, [group.id])
      lockedGroupIds.add(group.id)
      const reloaded = await loadFriendLedgerById(tx, group.id)
      if (!reloaded) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Unable to create a required friend ledger',
        })
      }
      group = reloaded
    }
    validateFriendLedgerForPair({
      group,
      pair,
      currency,
      currencyCode,
      allowMixedCurrency,
    })
    affectedGroupIds.add(group.id)
  }
  return [...affectedGroupIds]
}

export async function findFriendGroupIdsForPairs(
  client: SharedExpenseClient,
  pairs: RequiredPair[],
): Promise<string[]> {
  const ids = new Set<string>()
  const seen = new Set<string>()
  for (const pair of pairs) {
    if (seen.has(pair.key)) continue
    seen.add(pair.key)
    const group = await loadFriendLedgerByPairKey(client, pair.key)
    if (group) ids.add(group.id)
  }
  return [...ids]
}

export async function bumpGroupOfflineRevisions(
  tx: TxClient,
  groupIds: Iterable<string>,
): Promise<void> {
  for (const groupId of new Set(groupIds)) {
    await tx.group.updateMany({
      where: { id: groupId },
      data: { offlineContentRevision: { increment: 1 } },
    })
  }
}

export async function loadSharedParticipantAccounts(
  client: SharedExpenseClient,
  sharedExpenseId: string,
): Promise<SharedExpenseParticipantRow[]> {
  return client.sharedExpenseParticipant.findMany({
    where: { sharedExpenseId },
    select: sharedExpenseParticipantSelect,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
}

export type SharedExpenseObligationParticipant = {
  ledgerParticipantId: string
  accountId: string | null
  removedAt: Date | null
  /**
   * Set while this shared participant represents an invitee without an account,
   * pointing at the FRIEND group between inviter and pending invitee.
   */
  pendingFriendGroupId?: string | null
}

export type SharedExpenseObligationInput = {
  id: string
  expense: BalanceExpenseRow | null
  participants: SharedExpenseObligationParticipant[]
}

/**
 * Pairwise obligations in the expense's original (entered) currency. For
 * same-currency expenses this is byte-identical to ledger-currency obligations;
 * for converted expenses it re-derives from original-amount shares before any
 * per-destination FX snapshot is applied.
 */
export function getObligationsForStoredExpense(
  expense: BalanceExpenseRow,
): SuggestedSettlement[] {
  return getExpenseObligationsInOriginalCurrency(toBalanceExpense(expense))
}

export function getRequiredPairsForStoredExpense(
  input: SharedExpenseObligationInput,
): RequiredPair[] {
  if (!input.expense) return []
  return buildRequiredPairsFromObligations({
    obligations: getObligationsForStoredExpense(input.expense),
    participants: input.participants,
  })
}

async function activeSharedExpensePairKeysForAccounts(
  client: SharedExpenseClient,
  accountIds: string[],
): Promise<Set<string>> {
  const uniqueAccountIds = [...new Set(accountIds)]
  if (uniqueAccountIds.length < 2) return new Set()
  const sharedExpenses = await client.sharedExpense.findMany({
    where: {
      expenseId: { not: null },
      participants: {
        some: { accountId: { in: uniqueAccountIds }, removedAt: null },
      },
    },
    select: {
      id: true,
      participants: {
        select: {
          ledgerParticipantId: true,
          accountId: true,
          removedAt: true,
        },
      },
      expense: { select: balanceExpenseSelect },
    },
  })
  const accountSet = new Set(uniqueAccountIds)
  const keys = new Set<string>()
  for (const shared of sharedExpenses) {
    if (!shared.expense) continue
    const pairs = getRequiredPairsForStoredExpense({
      id: shared.id,
      expense: shared.expense,
      participants: shared.participants,
    })
    for (const pair of pairs) {
      if (accountSet.has(pair.accountA) && accountSet.has(pair.accountB)) {
        keys.add(pair.key)
      }
    }
  }
  return keys
}

/**
 * True when a FRIEND group's active account pair participates in any shared
 * expense (canonical or draft), even with zero derived obligation. Used to
 * block currency changes, which would corrupt projections or attach pending
 * drafts to a different ledger currency.
 */
export async function friendGroupParticipatesInSharedExpense(
  client: SharedExpenseClient,
  groupId: string,
): Promise<boolean> {
  const group = await client.group.findUnique({
    where: { id: groupId },
    select: {
      groupType: true,
      members: {
        where: { status: GroupMemberStatus.ACTIVE },
        select: { accountId: true },
      },
    },
  })
  if (!group || group.groupType !== GroupType.FRIEND) return false
  const accountIds = [
    ...new Set(group.members.map((member) => member.accountId)),
  ]
  if (accountIds.length === 0) return false
  if (accountIds.length === 1) {
    // Pending inviter-to-pending FRIEND group: block currency changes while a
    // shared expense (draft or canonical) carries the pending participant.
    const inviterAccountId = accountIds[0]!
    const pendingShared = await client.sharedExpense.findFirst({
      where: {
        AND: [
          {
            participants: {
              some: { accountId: inviterAccountId, removedAt: null },
            },
          },
          {
            participants: {
              some: {
                pendingFriendGroupId: groupId,
                removedAt: null,
              },
            },
          },
        ],
      },
      select: { id: true },
    })
    return pendingShared != null
  }
  for (let left = 0; left < accountIds.length; left++) {
    for (let right = left + 1; right < accountIds.length; right++) {
      const accountA = accountIds[left]!
      const accountB = accountIds[right]!
      const shared = await client.sharedExpense.findFirst({
        where: {
          AND: [
            {
              participants: {
                some: { accountId: accountA, removedAt: null },
              },
            },
            {
              participants: {
                some: { accountId: accountB, removedAt: null },
              },
            },
          ],
        },
        select: { id: true },
      })
      if (shared) return true
    }
  }
  return false
}

/**
 * True when a FRIEND group's active account pair carries a nonzero derived
 * obligation from at least one canonical shared expense. Participation alone is
 * not enough: a shared expense whose obligations only connect other
 * participants (zero obligation for this pair) must not block ledger deletion.
 * Drafts are not canonical and are excluded by `expenseId: { not: null }`.
 */
export async function friendGroupHasActiveSharedExpense(
  client: SharedExpenseClient,
  groupId: string,
): Promise<boolean> {
  const group = await client.group.findUnique({
    where: { id: groupId },
    select: {
      groupType: true,
      members: {
        where: { status: GroupMemberStatus.ACTIVE },
        select: { accountId: true },
      },
    },
  })
  if (!group || group.groupType !== GroupType.FRIEND) return false
  const accountIds = [
    ...new Set(group.members.map((member) => member.accountId)),
  ]
  if (accountIds.length === 0) return false
  if (accountIds.length === 1) {
    const inviterAccountId = accountIds[0]!
    const sharedExpenses =
      (await client.sharedExpense.findMany({
        where: {
          expenseId: { not: null },
          AND: [
            {
              participants: {
                some: { accountId: inviterAccountId, removedAt: null },
              },
            },
            {
              participants: {
                some: {
                  pendingFriendGroupId: groupId,
                  removedAt: null,
                },
              },
            },
          ],
        },
        select: {
          id: true,
          participants: {
            select: {
              ledgerParticipantId: true,
              accountId: true,
              removedAt: true,
              pendingFriendGroupId: true,
            },
          },
          expense: { select: balanceExpenseSelect },
        },
      })) ?? []
    for (const shared of sharedExpenses) {
      if (!shared.expense) continue
      const inviterParticipants = new Set(
        shared.participants
          .filter(
            (participant) =>
              participant.accountId === inviterAccountId &&
              participant.removedAt === null &&
              (participant.pendingFriendGroupId ?? null) === null,
          )
          .map((participant) => participant.ledgerParticipantId),
      )
      const pendingParticipants = new Set(
        shared.participants
          .filter(
            (participant) =>
              participant.removedAt === null &&
              (participant.pendingFriendGroupId ?? null) === groupId,
          )
          .map((participant) => participant.ledgerParticipantId),
      )
      if (inviterParticipants.size === 0 || pendingParticipants.size === 0) {
        continue
      }
      for (const leg of getObligationsForStoredExpense(shared.expense)) {
        if (leg.amount === 0) continue
        if (
          (inviterParticipants.has(leg.from) &&
            pendingParticipants.has(leg.to)) ||
          (pendingParticipants.has(leg.from) && inviterParticipants.has(leg.to))
        ) {
          return true
        }
      }
    }
    return false
  }
  const keys = await activeSharedExpensePairKeysForAccounts(client, accountIds)
  return keys.size > 0
}

export function buildRequiredPairsFromObligations(args: {
  obligations: Array<{ from: string; to: string; amount: number }>
  participants: SharedExpenseObligationParticipant[]
}): RequiredPair[] {
  const activeAccountByParticipant = new Map<string, string>()
  for (const participant of args.participants) {
    if (participant.removedAt != null || participant.accountId == null) continue
    if ((participant.pendingFriendGroupId ?? null) != null) continue
    activeAccountByParticipant.set(
      participant.ledgerParticipantId,
      participant.accountId,
    )
  }
  const pairs = new Map<string, RequiredPair>()
  for (const leg of args.obligations) {
    if (leg.amount === 0) continue
    const fromAccount = activeAccountByParticipant.get(leg.from)
    const toAccount = activeAccountByParticipant.get(leg.to)
    if (!fromAccount || !toAccount || fromAccount === toAccount) continue
    const key = friendPairKey(fromAccount, toAccount)
    if (!pairs.has(key)) {
      const [accountA, accountB] =
        fromAccount < toAccount
          ? [fromAccount, toAccount]
          : [toAccount, fromAccount]
      pairs.set(key, { key, accountA, accountB })
    }
  }
  return [...pairs.values()]
}

export type PendingFriendLedgerPair = {
  groupId: string
  inviterAccountId: string
  inviterLedgerParticipantId: string
  pendingInvitationId: string
  pendingLedgerParticipantId: string
  ledger: SharedExpenseCurrency
}

/**
 * Load the inviter-to-pending pair represented by a pending FRIEND group: one
 * active inviter member plus a PENDING invitation carrying the invitee's
 * pre-materialized ledger participant. Accepted groups (2 members /
 * friendPairKey set) are not pending pairs.
 */
export async function loadPendingFriendLedgerForGroup(
  client: SharedExpenseClient,
  groupId: string,
): Promise<PendingFriendLedgerPair | null> {
  const group = await client.group.findUnique({
    where: { id: groupId },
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
        select: { id: true, ledgerParticipantId: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    },
  })
  if (!group || group.groupType !== GroupType.FRIEND) return null
  if (group.friendPairKey != null) return null
  if (group.members.length !== 1) return null
  const inviter = group.members[0]!
  if (!inviter.ledgerParticipant) return null
  // A pending FRIEND group has one invitee; invitations are ordered
  // deterministically if legacy data carries more than one.
  const invitation = group.invitations[0]
  if (!invitation?.ledgerParticipantId) return null
  return {
    groupId: group.id,
    inviterAccountId: inviter.accountId,
    inviterLedgerParticipantId: inviter.ledgerParticipant.id,
    pendingInvitationId: invitation.id,
    pendingLedgerParticipantId: invitation.ledgerParticipantId,
    ledger: normalizeSharedExpenseCurrency(group.ledger),
  }
}

export type PendingRequiredPair = {
  pendingFriendGroupId: string
  inviterAccountId: string
  /** Shared-expense ledger participant id of the inviter account. */
  inviterSharedParticipantId: string
  /** Shared-expense ledger participant id of the pending participant. */
  pendingSharedParticipantId: string
  pendingGroup: PendingFriendLedgerPair
}

/**
 * Pending obligations that project onto an inviter-to-pending FRIEND ledger:
 * obligations in the original currency between the inviter account and a
 * pending participant linked to that pending group. Obligations between a
 * pending participant and any third party are intentionally excluded — they
 * stay visible in shared-expense detail and materialize only on acceptance.
 */
export async function getPendingRequiredPairsForStoredExpense(args: {
  client: SharedExpenseClient
  expense: BalanceExpenseRow | null
  participants: SharedExpenseObligationParticipant[]
}): Promise<PendingRequiredPair[]> {
  if (!args.expense) return []
  const obligations = getObligationsForStoredExpense(args.expense)
  if (obligations.length === 0) return []

  const pendingGroupByParticipant = new Map<string, string>()
  const activeAccountByParticipant = new Map<string, string>()
  for (const participant of args.participants) {
    if (participant.removedAt != null) continue
    const pendingGroupId = participant.pendingFriendGroupId ?? null
    if (pendingGroupId != null) {
      pendingGroupByParticipant.set(
        participant.ledgerParticipantId,
        pendingGroupId,
      )
      continue
    }
    if (participant.accountId != null) {
      activeAccountByParticipant.set(
        participant.ledgerParticipantId,
        participant.accountId,
      )
    }
  }
  if (pendingGroupByParticipant.size === 0) return []

  const groupCache = new Map<string, PendingFriendLedgerPair | null>()
  const loadPendingGroup = async (groupId: string) => {
    if (groupCache.has(groupId)) return groupCache.get(groupId) ?? null
    const loaded = await loadPendingFriendLedgerForGroup(args.client, groupId)
    groupCache.set(groupId, loaded)
    return loaded
  }

  const pairs = new Map<string, PendingRequiredPair>()
  for (const leg of obligations) {
    if (leg.amount === 0) continue
    const fromPendingGroup = pendingGroupByParticipant.get(leg.from)
    const toPendingGroup = pendingGroupByParticipant.get(leg.to)
    // Pending-to-pending legs are third-party obligations until both accept.
    if (fromPendingGroup && toPendingGroup) continue
    const pendingGroupId = fromPendingGroup ?? toPendingGroup
    if (!pendingGroupId) continue
    const pendingSharedParticipantId = fromPendingGroup ? leg.from : leg.to
    const inviterSharedParticipantId = fromPendingGroup ? leg.to : leg.from
    const inviterAccountId = activeAccountByParticipant.get(
      inviterSharedParticipantId,
    )
    if (!inviterAccountId) continue
    const pendingGroup = await loadPendingGroup(pendingGroupId)
    if (!pendingGroup) continue
    if (pendingGroup.inviterAccountId !== inviterAccountId) continue
    const key = `${pendingGroupId}:${inviterSharedParticipantId}:${pendingSharedParticipantId}`
    if (pairs.has(key)) continue
    pairs.set(key, {
      pendingFriendGroupId: pendingGroupId,
      inviterAccountId,
      inviterSharedParticipantId,
      pendingSharedParticipantId,
      pendingGroup,
    })
  }
  return [...pairs.values()]
}

/**
 * Destination currencies that need frozen snapshots for a shared-expense write:
 * the shared ledger currency (default for missing pair ledgers and future
 * acceptance materialization), existing required pair ledger currencies, and
 * pending inviter-to-pending ledger currencies.
 */
export async function collectSharedExpenseFxDestinations(args: {
  client: SharedExpenseClient
  sharedLedgerCurrency: SharedExpenseCurrency
  requiredPairs: RequiredPair[]
  pendingPairs?: ReadonlyArray<{ pendingGroup: PendingFriendLedgerPair }>
}): Promise<SharedExpenseCurrency[]> {
  const destinations = new Map<string, SharedExpenseCurrency>()
  const add = (currency: SharedExpenseCurrency) => {
    const normalized = normalizeSharedExpenseCurrency(currency)
    const key = sharedExpenseCurrencyKey(normalized)
    if (!destinations.has(key)) destinations.set(key, normalized)
  }

  add(args.sharedLedgerCurrency)

  const pairKeys = [...new Set(args.requiredPairs.map((pair) => pair.key))]
  if (pairKeys.length > 0) {
    const groups = await args.client.group.findMany({
      where: {
        groupType: GroupType.FRIEND,
        friendPairKey: { in: pairKeys },
      },
      select: {
        friendPairKey: true,
        ledger: { select: { currency: true, currencyCode: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    const currencyByPairKey = new Map<string, SharedExpenseCurrency>()
    for (const group of groups) {
      if (!group.friendPairKey || currencyByPairKey.has(group.friendPairKey)) {
        continue
      }
      currencyByPairKey.set(
        group.friendPairKey,
        normalizeSharedExpenseCurrency(group.ledger),
      )
    }
    for (const key of pairKeys) {
      const currency = currencyByPairKey.get(key)
      if (currency) add(currency)
    }
  }

  for (const pending of args.pendingPairs ?? []) {
    add(pending.pendingGroup.ledger)
  }

  return [...destinations.values()]
}

export type SharedExpenseFxWritePreparation = {
  originalCurrency: SharedExpenseCurrency
  lookupDate: string
  obligations: SuggestedSettlement[]
  requiredPairs: RequiredPair[]
  pendingPairs: PendingRequiredPair[]
  destinations: SharedExpenseCurrency[]
  snapshots: SharedExpenseFxSnapshot[]
  storedSnapshots: StoredSharedExpenseFxSnapshots
}

/**
 * Mutation integration entry point: derive original-currency obligations,
 * resolve required/pending pair destinations, and resolve frozen snapshots
 * (preserving stored ones on historical edits unless source/date/destination
 * changed or a manual rate is supplied). Performs reads only; persist with
 * `persistSharedExpenseFxSnapshots` and reconcile pair ledgers inside the same
 * transaction.
 */
export async function prepareSharedExpenseFxForWrite(args: {
  client: SharedExpenseClient
  expense: BalanceExpenseRow
  participants: SharedExpenseObligationParticipant[]
  sharedLedger: SharedExpenseCurrency
  existingFxSnapshots?: unknown
  /** Persisted expense date before the write, when known. */
  previousExpenseDate?: Date | string | null
  manualRates?: readonly SharedExpenseFxManualRate[]
  todayIso?: string
  fx?: SharedExpenseFxServiceOptions
  preserveExisting?: boolean
}): Promise<SharedExpenseFxWritePreparation> {
  const sharedLedger = normalizeSharedExpenseCurrency(args.sharedLedger)
  const { originalCurrency, obligations } =
    getSharedExpenseObligationsInOriginalCurrency(args.expense, sharedLedger)
  const requiredPairs = buildRequiredPairsFromObligations({
    obligations,
    participants: args.participants,
  })
  const pendingPairs = await getPendingRequiredPairsForStoredExpense({
    client: args.client,
    expense: args.expense,
    participants: args.participants,
  })
  const destinations = await collectSharedExpenseFxDestinations({
    client: args.client,
    sharedLedgerCurrency: sharedLedger,
    requiredPairs,
    pendingPairs,
  })
  let previousExpenseDate = args.previousExpenseDate
  if (
    previousExpenseDate === undefined &&
    parseSharedExpenseFxSnapshots(args.existingFxSnapshots).length > 0
  ) {
    // Mutations update pre-loads existing snapshots without the previous
    // expense date; read it so a past -> future date change still refreshes
    // legacy snapshots that predate the embedded expense-date marker.
    const previousExpense = await args.client.expense?.findUnique({
      where: { id: args.expense.id },
      select: { expenseDate: true },
    })
    previousExpenseDate = previousExpense?.expenseDate ?? undefined
  }
  const resolved: ResolveSharedExpenseFxSnapshotsResult =
    await resolveSharedExpenseFxSnapshots({
      expenseDate: args.expense.expenseDate,
      previousExpenseDate,
      originalCurrency,
      destinations,
      existingSnapshots: args.existingFxSnapshots,
      manualRates: args.manualRates,
      todayIso: args.todayIso,
      fx: args.fx,
      preserveExisting: args.preserveExisting,
    })
  return {
    originalCurrency,
    lookupDate: resolved.lookupDate,
    obligations,
    requiredPairs,
    pendingPairs,
    destinations,
    snapshots: resolved.snapshots,
    storedSnapshots: mergeSharedExpenseFxSnapshotsForPersistence({
      existingSnapshots: args.existingFxSnapshots,
      liveDestinations: destinations,
      resolvedSnapshots: resolved.snapshots,
    }),
  }
}

export async function persistSharedExpenseFxSnapshots(args: {
  tx: TxClient
  sharedExpenseId: string
  snapshots: StoredSharedExpenseFxSnapshots | null
}): Promise<void> {
  await args.tx.sharedExpense.update({
    where: { id: args.sharedExpenseId },
    data: {
      fxSnapshots: args.snapshots === null ? Prisma.DbNull : args.snapshots,
    },
  })
}

const pendingAcceptanceSharedExpenseSelect = {
  id: true,
  ledgerId: true,
  ledger: { select: { currency: true, currencyCode: true } },
  fxSnapshots: true,
  participants: {
    select: sharedExpenseParticipantSelect,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
  expense: { select: balanceExpenseSelect },
} satisfies Prisma.SharedExpenseSelect

export type ReconcilePendingSharedAcceptanceResult = {
  sharedExpenseIds: string[]
  groupIds: string[]
  relinkedParticipants: number
}

/**
 * Reusable acceptance hook for invitations that turn a pending FRIEND group
 * into a real pair ledger:
 *
 * 1. Relinks shared-expense participants carrying `pendingFriendGroupId` to the
 *    accepted account and clears the pending pointer.
 * 2. Recomputes frozen per-destination snapshots for every affected shared expense
 *    (preserving existing ones; resolving any newly required destination at
 *    write time, never on read).
 * 3. Reconciles all required pair ledgers in mixed-currency mode, creating missing
 *    third-party pair ledgers in the shared ledger currency, and bumps offline
 *    revisions for every affected pair group.
 */
export async function reconcileSharedExpensePendingAcceptance(args: {
  tx: TxClient
  pendingFriendGroupId: string
  acceptedAccountId: string
  todayIso?: string
  fx?: SharedExpenseFxServiceOptions
}): Promise<ReconcilePendingSharedAcceptanceResult> {
  const { tx, pendingFriendGroupId, acceptedAccountId } = args
  const initialPending = await tx.sharedExpenseParticipant.findMany({
    where: { pendingFriendGroupId, removedAt: null },
    select: { id: true, sharedExpenseId: true },
  })
  if (initialPending.length === 0) {
    return { sharedExpenseIds: [], groupIds: [], relinkedParticipants: 0 }
  }
  const sharedExpenseIds = [
    ...new Set(initialPending.map((row) => row.sharedExpenseId)),
  ].sort()
  for (const sharedExpenseId of sharedExpenseIds) {
    await lockSharedExpense(tx, sharedExpenseId)
  }
  const pendingAfterLock = await tx.sharedExpenseParticipant.findMany({
    where: { pendingFriendGroupId, removedAt: null },
    select: { id: true, sharedExpenseId: true },
  })
  if (pendingAfterLock.length === 0) {
    return { sharedExpenseIds: [], groupIds: [], relinkedParticipants: 0 }
  }
  const affectedSharedExpenseIds = [
    ...new Set(pendingAfterLock.map((row) => row.sharedExpenseId)),
  ].sort()

  const relinkData = {
    accountId: acceptedAccountId,
    pendingFriendGroupId: null,
  }
  await tx.sharedExpenseParticipant.updateMany({
    where: {
      id: { in: pendingAfterLock.map((row) => row.id) },
      pendingFriendGroupId,
      removedAt: null,
    },
    data: relinkData,
  })

  const affectedGroupIds = new Set<string>()
  for (const sharedExpenseId of affectedSharedExpenseIds) {
    const loaded = await tx.sharedExpense.findUnique({
      where: { id: sharedExpenseId },
      select: pendingAcceptanceSharedExpenseSelect,
    })
    if (!loaded?.expense) continue
    const sharedLedger = normalizeSharedExpenseCurrency(loaded.ledger)
    const preparation = await prepareSharedExpenseFxForWrite({
      client: tx,
      expense: loaded.expense,
      participants: loaded.participants,
      sharedLedger,
      existingFxSnapshots: loaded.fxSnapshots,
      previousExpenseDate: loaded.expense.expenseDate,
      todayIso: args.todayIso,
      fx: args.fx,
    })
    await persistSharedExpenseFxSnapshots({
      tx,
      sharedExpenseId,
      snapshots: preparation.storedSnapshots,
    })
    const groupIds = await reconcileRequiredPairLedgers({
      tx,
      currency: sharedLedger.currency,
      currencyCode: sharedLedger.currencyCode,
      pairs: preparation.requiredPairs,
      allowMixedCurrency: true,
    })
    for (const groupId of groupIds) affectedGroupIds.add(groupId)
    const { assertSharedExpenseFxWriteConsistent } =
      await import('./fx-write-guard')
    await assertSharedExpenseFxWriteConsistent({
      tx,
      sharedExpenseId,
      todayIso: args.todayIso,
    })
  }
  await bumpGroupOfflineRevisions(tx, affectedGroupIds)
  return {
    sharedExpenseIds: affectedSharedExpenseIds,
    groupIds: [...affectedGroupIds],
    relinkedParticipants: pendingAfterLock.length,
  }
}
