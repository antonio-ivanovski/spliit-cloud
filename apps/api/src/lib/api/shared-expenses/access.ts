import { TRPCError } from '@trpc/server'

import { GroupMemberStatus, GroupType, Prisma, prisma } from '@spliit/db'
import { getExpenseObligations, type SuggestedSettlement } from '@spliit/domain'

import { createFriendLedger } from '../friends'
import {
  balanceExpenseSelect,
  toBalanceExpense,
  type BalanceExpenseRow,
} from '../selects/balance-expense'

export type TxClient = Prisma.TransactionClient
export type SharedExpenseClient = TxClient | typeof prisma

export const sharedExpenseParticipantSelect = {
  id: true,
  sharedExpenseId: true,
  ledgerParticipantId: true,
  accountId: true,
  removedAt: true,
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
}): void {
  const { group, pair, currency, currencyCode } = args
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
  if (
    !group.ledger ||
    group.ledger.currency !== currency ||
    (group.ledger.currencyCode ?? null) !== (currencyCode ?? null)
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
}): Promise<string[]> {
  const { tx, currency, currencyCode, pairs } = args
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
    validateFriendLedgerForPair({ group, pair, currency, currencyCode })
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

export type SharedExpenseObligationInput = {
  id: string
  expense: BalanceExpenseRow | null
  participants: Array<{
    ledgerParticipantId: string
    accountId: string | null
    removedAt: Date | null
  }>
}

export function getObligationsForStoredExpense(
  expense: BalanceExpenseRow,
): SuggestedSettlement[] {
  return getExpenseObligations(toBalanceExpense(expense))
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
  if (accountIds.length < 2) return false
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
  if (accountIds.length < 2) return false
  const keys = await activeSharedExpensePairKeysForAccounts(client, accountIds)
  return keys.size > 0
}

export function buildRequiredPairsFromObligations(args: {
  obligations: Array<{ from: string; to: string; amount: number }>
  participants: Array<{
    ledgerParticipantId: string
    accountId: string | null
    removedAt: Date | null
  }>
}): RequiredPair[] {
  const activeAccountByParticipant = new Map<string, string>()
  for (const participant of args.participants) {
    if (participant.removedAt != null || participant.accountId == null) continue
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
