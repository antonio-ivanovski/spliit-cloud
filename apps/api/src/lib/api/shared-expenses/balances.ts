import { GroupMemberStatus, GroupType, prisma } from '@spliit/db'
import { type BalanceExpense } from '@spliit/domain'

import {
  balanceExpenseSelect,
  type BalanceExpenseRow,
} from '../selects/balance-expense'
import {
  bumpGroupOfflineRevisions,
  findFriendGroupIdsForPairs,
  getObligationsForStoredExpense,
  getRequiredPairsForStoredExpense,
  reconcileRequiredPairLedgers,
  type RequiredPair,
  type SharedExpenseClient,
  type TxClient,
} from './access'

export { getObligationsForStoredExpense, getRequiredPairsForStoredExpense }
export type { SharedExpenseObligationInput } from './access'

/**
 * Derive synthetic balance expenses for a two-person FRIEND ledger from shared
 * expenses where both active members are canonical participants. Obligations
 * are recomputed on read (no persisted debt rows) and projected onto the pair
 * ledger's own ledger participant ids. Edges touching removed/deleted accounts
 * are ignored.
 */
export async function getFriendLedgerSharedBalanceExpenses(
  groupId: string,
  ledgerId?: string,
  client: SharedExpenseClient = prisma,
  options: { asOf?: Date } = {},
): Promise<BalanceExpense[]> {
  const group = await client.group.findUnique({
    where: { id: groupId },
    select: {
      id: true,
      groupType: true,
      ledgerId: true,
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
  if (!group || group.groupType !== GroupType.FRIEND) return []
  const resolvedLedgerId = ledgerId ?? group.ledgerId
  if (resolvedLedgerId !== group.ledgerId) return []

  const memberParticipants = group.members.filter(
    (
      member,
    ): member is {
      accountId: string
      ledgerParticipant: { id: string }
    } => member.ledgerParticipant != null,
  )
  if (memberParticipants.length !== 2) return []
  const [memberA, memberB] = memberParticipants
  if (memberA.accountId === memberB.accountId) return []

  const pairParticipantByAccount = new Map<string, string>([
    [memberA.accountId, memberA.ledgerParticipant.id],
    [memberB.accountId, memberB.ledgerParticipant.id],
  ])

  const sharedExpenses =
    (await client.sharedExpense.findMany({
      where: {
        expenseId: { not: null },
        ...(options.asOf
          ? { expense: { is: { expenseDate: { lte: options.asOf } } } }
          : {}),
        AND: [
          {
            participants: {
              some: { accountId: memberA.accountId, removedAt: null },
            },
          },
          {
            participants: {
              some: { accountId: memberB.accountId, removedAt: null },
            },
          },
        ],
      },
      select: {
        id: true,
        ledger: { select: { currency: true, currencyCode: true } },
        participants: {
          select: {
            ledgerParticipantId: true,
            accountId: true,
            removedAt: true,
          },
        },
        expense: { select: balanceExpenseSelect },
      },
    })) ?? []

  const synthetic: BalanceExpense[] = []
  for (const shared of sharedExpenses) {
    if (!shared.expense) continue
    if (
      shared.ledger.currency !== group.ledger.currency ||
      (shared.ledger.currencyCode ?? null) !==
        (group.ledger.currencyCode ?? null)
    ) {
      continue
    }
    const activeAccountBySharedParticipant = new Map<string, string>()
    for (const participant of shared.participants) {
      if (participant.removedAt != null || participant.accountId == null) {
        continue
      }
      activeAccountBySharedParticipant.set(
        participant.ledgerParticipantId,
        participant.accountId,
      )
    }
    const activeAccounts = new Set(activeAccountBySharedParticipant.values())
    if (
      !activeAccounts.has(memberA.accountId) ||
      !activeAccounts.has(memberB.accountId)
    ) {
      continue
    }

    const obligations = getObligationsForStoredExpense(shared.expense)
    for (const leg of obligations) {
      if (leg.amount === 0) continue
      const fromAccount = activeAccountBySharedParticipant.get(leg.from)
      const toAccount = activeAccountBySharedParticipant.get(leg.to)
      if (!fromAccount || !toAccount || fromAccount === toAccount) continue
      const matchesPair =
        (fromAccount === memberA.accountId &&
          toAccount === memberB.accountId) ||
        (fromAccount === memberB.accountId && toAccount === memberA.accountId)
      if (!matchesPair) continue
      const fromPairParticipant = pairParticipantByAccount.get(fromAccount)
      const toPairParticipant = pairParticipantByAccount.get(toAccount)
      if (!fromPairParticipant || !toPairParticipant) continue
      synthetic.push({
        id: `shared:${shared.id}:${leg.from}:${leg.to}`,
        amount: leg.amount,
        // Creditor paid the obligation; debtor owes it. Exact BY_AMOUNT on the
        // paid-by side avoids any rounding redistribution.
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [
          {
            participant: { id: toPairParticipant },
            shares: leg.amount,
          },
        ],
        splitMode: 'EVENLY',
        paidFor: [
          {
            participant: { id: fromPairParticipant },
            shares: 1,
          },
        ],
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        conversionSource: null,
        items: [],
        itemizedRemainder: null,
      })
    }
  }
  return synthetic
}

export async function getSharedExpensePairGroupIdsForMutation(args: {
  client: SharedExpenseClient
  sharedExpenseId: string
}): Promise<{
  participants: Array<{
    ledgerParticipantId: string
    accountId: string | null
    removedAt: Date | null
  }>
  expense: BalanceExpenseRow | null
}> {
  const sharedExpense = await args.client.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: {
      expense: { select: balanceExpenseSelect },
      participants: {
        select: {
          ledgerParticipantId: true,
          accountId: true,
          removedAt: true,
        },
      },
    },
  })
  return {
    participants: sharedExpense?.participants ?? [],
    expense: sharedExpense?.expense ?? null,
  }
}

/**
 * Recompute required pair ledgers after a shared-expense write, ensure they
 * exist in the shared currency and return every old + new affected pair group
 * id for offline revision bumping.
 */
export async function reconcileSharedExpensePairLedgers(args: {
  tx: TxClient
  sharedExpenseId: string
  currency: string
  currencyCode: string | null
  oldPairGroups: string[]
  pairs: RequiredPair[]
}): Promise<string[]> {
  const newGroupIds = await reconcileRequiredPairLedgers({
    tx: args.tx,
    currency: args.currency,
    currencyCode: args.currencyCode,
    pairs: args.pairs,
  })
  const all = [...new Set([...args.oldPairGroups, ...newGroupIds])]
  await bumpGroupOfflineRevisions(args.tx, all)
  return all
}

export async function getOldAffectedPairGroups(args: {
  client: SharedExpenseClient
  sharedExpenseId: string
}): Promise<{ pairGroupIds: string[]; pairs: RequiredPair[] }> {
  const snapshot = await getSharedExpensePairGroupIdsForMutation(args)
  const pairs = getRequiredPairsForStoredExpense({
    id: args.sharedExpenseId,
    expense: snapshot.expense,
    participants: snapshot.participants,
  })
  const pairGroupIds = await findFriendGroupIdsForPairs(args.client, pairs)
  return { pairGroupIds, pairs }
}
