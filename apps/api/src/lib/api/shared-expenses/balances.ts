import {
  GroupInvitationStatus,
  GroupMemberStatus,
  GroupType,
  prisma,
  type Prisma,
} from '@spliit/db'
import type { BalanceExpense } from '@spliit/domain'

import {
  balanceExpenseSelect,
  type BalanceExpenseRow,
} from '../selects/balance-expense'
import {
  bumpGroupOfflineRevisions,
  findFriendGroupIdsForPairs,
  getObligationsForStoredExpense,
  getPendingRequiredPairsForStoredExpense,
  getRequiredPairsForStoredExpense,
  reconcileRequiredPairLedgers,
  type RequiredPair,
  type SharedExpenseClient,
  type SharedExpenseObligationParticipant,
  type TxClient,
} from './access'
import {
  findSharedExpenseFxSnapshot,
  getSharedExpenseObligationsInOriginalCurrency,
  normalizeSharedExpenseCurrency,
  parseSharedExpenseFxSnapshots,
  tryConvertSharedExpenseObligationAmount,
  type SharedExpenseCurrency,
} from './fx'

export { getObligationsForStoredExpense, getRequiredPairsForStoredExpense }
export type { SharedExpenseObligationInput } from './access'

type SharedExpensePairProjectionRow = {
  id: string
  ledger: { currency: string; currencyCode: string | null }
  fxSnapshots?: unknown
  participants: Array<{
    ledgerParticipantId: string
    accountId: string | null
    removedAt: Date | null
    pendingFriendGroupId?: string | null
  }>
  expense: BalanceExpenseRow | null
}

const sharedExpensePairProjectionSelect = {
  id: true,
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
  expense: { select: balanceExpenseSelect },
} satisfies Prisma.SharedExpenseSelect

type ActivePairMember = {
  accountId: string
  ledgerParticipantId: string
}

function syntheticSharedPairExpense(args: {
  sharedExpenseId: string
  fromSharedParticipantId: string
  toSharedParticipantId: string
  fromPairParticipantId: string
  toPairParticipantId: string
  amount: number
}): BalanceExpense {
  return {
    id: `shared:${args.sharedExpenseId}:${args.fromSharedParticipantId}:${args.toSharedParticipantId}`,
    amount: args.amount,
    // Creditor paid the obligation; debtor owes it. Exact BY_AMOUNT on the
    // paid-by side avoids any rounding redistribution.
    paidBySplitMode: 'BY_AMOUNT',
    paidByList: [
      {
        participant: { id: args.toPairParticipantId },
        shares: args.amount,
      },
    ],
    splitMode: 'EVENLY',
    paidFor: [
      {
        participant: { id: args.fromPairParticipantId },
        shares: 1,
      },
    ],
    originalAmount: null,
    originalCurrency: null,
    conversionRate: null,
    conversionSource: null,
    items: [],
    itemizedRemainder: null,
  }
}

function projectLegToPairCurrency(args: {
  leg: { from: string; to: string; amount: number }
  snapshots: ReturnType<typeof parseSharedExpenseFxSnapshots>
  originalCurrency: SharedExpenseCurrency
  pairLedger: SharedExpenseCurrency
}): number | null {
  if (args.leg.amount === 0) return null
  const converted = tryConvertSharedExpenseObligationAmount({
    amount: args.leg.amount,
    from: args.originalCurrency,
    to: args.pairLedger,
    snapshot: findSharedExpenseFxSnapshot(args.snapshots, args.pairLedger),
  })
  if (converted == null || converted === 0) return null
  return converted
}

async function projectActivePairSharedExpenses(args: {
  client: SharedExpenseClient
  groupLedger: SharedExpenseCurrency
  memberA: ActivePairMember
  memberB: ActivePairMember
  asOf?: Date
}): Promise<BalanceExpense[]> {
  const where: Prisma.SharedExpenseWhereInput = {
    expenseId: { not: null },
    ...(args.asOf
      ? { expense: { is: { expenseDate: { lte: args.asOf } } } }
      : {}),
    AND: [
      {
        participants: {
          some: { accountId: args.memberA.accountId, removedAt: null },
        },
      },
      {
        participants: {
          some: { accountId: args.memberB.accountId, removedAt: null },
        },
      },
    ],
  }
  const sharedExpenses =
    ((await args.client.sharedExpense.findMany({
      where,
      select: sharedExpensePairProjectionSelect,
    })) as unknown as SharedExpensePairProjectionRow[]) ?? []

  const pairParticipantByAccount = new Map<string, string>([
    [args.memberA.accountId, args.memberA.ledgerParticipantId],
    [args.memberB.accountId, args.memberB.ledgerParticipantId],
  ])
  const synthetic: BalanceExpense[] = []
  for (const shared of sharedExpenses) {
    if (!shared.expense) continue
    const sharedLedger = normalizeSharedExpenseCurrency(shared.ledger)
    const { originalCurrency, obligations } =
      getSharedExpenseObligationsInOriginalCurrency(
        shared.expense,
        sharedLedger,
      )
    const snapshots = parseSharedExpenseFxSnapshots(shared.fxSnapshots)

    const activeAccountBySharedParticipant = new Map<string, string>()
    for (const participant of shared.participants) {
      if (participant.removedAt != null || participant.accountId == null) {
        continue
      }
      if ((participant.pendingFriendGroupId ?? null) != null) continue
      activeAccountBySharedParticipant.set(
        participant.ledgerParticipantId,
        participant.accountId,
      )
    }
    const activeAccounts = new Set(activeAccountBySharedParticipant.values())
    if (
      !activeAccounts.has(args.memberA.accountId) ||
      !activeAccounts.has(args.memberB.accountId)
    ) {
      continue
    }

    for (const leg of obligations) {
      if (leg.amount === 0) continue
      const fromAccount = activeAccountBySharedParticipant.get(leg.from)
      const toAccount = activeAccountBySharedParticipant.get(leg.to)
      if (!fromAccount || !toAccount || fromAccount === toAccount) continue
      const matchesPair =
        (fromAccount === args.memberA.accountId &&
          toAccount === args.memberB.accountId) ||
        (fromAccount === args.memberB.accountId &&
          toAccount === args.memberA.accountId)
      if (!matchesPair) continue
      const fromPairParticipant = pairParticipantByAccount.get(fromAccount)
      const toPairParticipant = pairParticipantByAccount.get(toAccount)
      if (!fromPairParticipant || !toPairParticipant) continue
      const convertedAmount = projectLegToPairCurrency({
        leg,
        snapshots,
        originalCurrency,
        pairLedger: args.groupLedger,
      })
      if (convertedAmount == null) continue
      synthetic.push(
        syntheticSharedPairExpense({
          sharedExpenseId: shared.id,
          fromSharedParticipantId: leg.from,
          toSharedParticipantId: leg.to,
          fromPairParticipantId: fromPairParticipant,
          toPairParticipantId: toPairParticipant,
          amount: convertedAmount,
        }),
      )
    }
  }
  return synthetic
}

async function projectPendingPairSharedExpenses(args: {
  client: SharedExpenseClient
  pendingGroupId: string
  groupLedger: SharedExpenseCurrency
  inviterAccountId: string
  inviterLedgerParticipantId: string
  pendingLedgerParticipantId: string
  asOf?: Date
}): Promise<BalanceExpense[]> {
  const where = {
    expenseId: { not: null },
    ...(args.asOf
      ? { expense: { is: { expenseDate: { lte: args.asOf } } } }
      : {}),
    AND: [
      {
        participants: {
          some: { accountId: args.inviterAccountId, removedAt: null },
        },
      },
      {
        participants: {
          some: {
            pendingFriendGroupId: args.pendingGroupId,
            removedAt: null,
          },
        },
      },
    ],
  } as unknown as Prisma.SharedExpenseWhereInput
  const sharedExpenses =
    ((await args.client.sharedExpense.findMany({
      where,
      select: sharedExpensePairProjectionSelect,
    })) as unknown as SharedExpensePairProjectionRow[]) ?? []

  const synthetic: BalanceExpense[] = []
  for (const shared of sharedExpenses) {
    if (!shared.expense) continue
    const sharedLedger = normalizeSharedExpenseCurrency(shared.ledger)
    const { originalCurrency, obligations } =
      getSharedExpenseObligationsInOriginalCurrency(
        shared.expense,
        sharedLedger,
      )
    const snapshots = parseSharedExpenseFxSnapshots(shared.fxSnapshots)

    const activeAccountBySharedParticipant = new Map<string, string>()
    const pendingSharedParticipants: string[] = []
    for (const participant of shared.participants) {
      if (participant.removedAt != null) continue
      const pendingGroupId = participant.pendingFriendGroupId ?? null
      if (pendingGroupId === args.pendingGroupId) {
        pendingSharedParticipants.push(participant.ledgerParticipantId)
        continue
      }
      if (pendingGroupId != null || participant.accountId == null) continue
      activeAccountBySharedParticipant.set(
        participant.ledgerParticipantId,
        participant.accountId,
      )
    }
    const inviterSharedParticipantId = [
      ...activeAccountBySharedParticipant.entries(),
    ].find(([, accountId]) => accountId === args.inviterAccountId)?.[0]
    if (!inviterSharedParticipantId) continue
    if (pendingSharedParticipants.length !== 1) continue
    const pendingSharedParticipantId = pendingSharedParticipants[0]!

    for (const leg of obligations) {
      if (leg.amount === 0) continue
      let fromPairParticipant: string
      let toPairParticipant: string
      if (
        leg.from === inviterSharedParticipantId &&
        leg.to === pendingSharedParticipantId
      ) {
        fromPairParticipant = args.inviterLedgerParticipantId
        toPairParticipant = args.pendingLedgerParticipantId
      } else if (
        leg.from === pendingSharedParticipantId &&
        leg.to === inviterSharedParticipantId
      ) {
        fromPairParticipant = args.pendingLedgerParticipantId
        toPairParticipant = args.inviterLedgerParticipantId
      } else {
        // Third-party obligations stay visible only in shared-expense detail
        // until the pending account accepts and a real pair ledger exists.
        continue
      }
      const convertedAmount = projectLegToPairCurrency({
        leg,
        snapshots,
        originalCurrency,
        pairLedger: args.groupLedger,
      })
      if (convertedAmount == null) continue
      synthetic.push(
        syntheticSharedPairExpense({
          sharedExpenseId: shared.id,
          fromSharedParticipantId: leg.from,
          toSharedParticipantId: leg.to,
          fromPairParticipantId: fromPairParticipant,
          toPairParticipantId: toPairParticipant,
          amount: convertedAmount,
        }),
      )
    }
  }
  return synthetic
}

/**
 * Derive synthetic balance expenses for a two-person FRIEND ledger from shared
 * expenses involving the pair. Obligations are derived in the expense's
 * original currency and converted per pair ledger via frozen FX snapshots
 * stored on the shared expense (never live FX on read).
 *
 * A pending (inviter-to-pending) FRIEND group projects obligations between the
 * inviter account and the pending participant onto the pending group ledger;
 * third-party obligations remain visible only in shared-expense detail until
 * acceptance materializes the missing pair ledgers.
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
      friendPairKey: true,
      ledger: { select: { currency: true, currencyCode: true } },
      members: {
        where: { status: GroupMemberStatus.ACTIVE },
        select: {
          accountId: true,
          ledgerParticipant: { select: { id: true } },
        },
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
  if (!group || group.groupType !== GroupType.FRIEND) return []
  const resolvedLedgerId = ledgerId ?? group.ledgerId
  if (resolvedLedgerId !== group.ledgerId) return []
  const groupLedger = normalizeSharedExpenseCurrency(group.ledger)

  const memberParticipants = group.members.filter(
    (
      member,
    ): member is {
      accountId: string
      ledgerParticipant: { id: string }
    } => member.ledgerParticipant != null,
  )

  if (
    memberParticipants.length === 2 &&
    memberParticipants[0]!.accountId !== memberParticipants[1]!.accountId
  ) {
    const [memberA, memberB] = memberParticipants
    return projectActivePairSharedExpenses({
      client,
      groupLedger,
      memberA: {
        accountId: memberA!.accountId,
        ledgerParticipantId: memberA!.ledgerParticipant.id,
      },
      memberB: {
        accountId: memberB!.accountId,
        ledgerParticipantId: memberB!.ledgerParticipant.id,
      },
      asOf: options.asOf,
    })
  }

  if (
    memberParticipants.length === 1 &&
    (group.friendPairKey ?? null) == null
  ) {
    const inviter = memberParticipants[0]!
    const pendingInvitation = (group.invitations ?? []).find(
      (invitation) => invitation.ledgerParticipantId != null,
    )
    if (!pendingInvitation?.ledgerParticipantId) return []
    return projectPendingPairSharedExpenses({
      client,
      pendingGroupId: group.id,
      groupLedger,
      inviterAccountId: inviter.accountId,
      inviterLedgerParticipantId: inviter.ledgerParticipant.id,
      pendingLedgerParticipantId: pendingInvitation.ledgerParticipantId,
      asOf: options.asOf,
    })
  }
  return []
}

const sharedExpenseMutationParticipantSelect = {
  ledgerParticipantId: true,
  accountId: true,
  removedAt: true,
  pendingFriendGroupId: true,
} satisfies Prisma.SharedExpenseParticipantSelect

const sharedExpenseMutationSnapshotSelect = {
  expense: { select: balanceExpenseSelect },
  fxSnapshots: true,
  participants: { select: sharedExpenseMutationParticipantSelect },
} satisfies Prisma.SharedExpenseSelect

type SharedExpenseMutationSnapshotRow = {
  expense: BalanceExpenseRow | null
  fxSnapshots?: unknown
  participants: SharedExpenseObligationParticipant[]
}

export async function getSharedExpensePairGroupIdsForMutation(args: {
  client: SharedExpenseClient
  sharedExpenseId: string
}): Promise<{
  participants: SharedExpenseObligationParticipant[]
  expense: BalanceExpenseRow | null
  fxSnapshots?: unknown
}> {
  const sharedExpense = (await args.client.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: sharedExpenseMutationSnapshotSelect,
  })) as unknown as SharedExpenseMutationSnapshotRow | null
  return {
    participants: sharedExpense?.participants ?? [],
    expense: sharedExpense?.expense ?? null,
    fxSnapshots: sharedExpense?.fxSnapshots,
  }
}

/**
 * Recompute required pair ledgers after a shared-expense write, ensure they
 * exist in the shared currency and return every old + new affected pair group
 * id for offline revision bumping. Pending inviter-to-pending group ids are
 * included through `pendingGroupIds` so their projections also bump.
 */
export async function reconcileSharedExpensePairLedgers(args: {
  tx: TxClient
  sharedExpenseId: string
  currency: string
  currencyCode: string | null
  oldPairGroups: string[]
  pairs: RequiredPair[]
  /** Mixed-currency mode: existing pair ledgers keep their own currency. */
  allowMixedCurrency?: boolean
  /** Pending friend group ids whose projections changed. */
  pendingGroupIds?: string[]
}): Promise<string[]> {
  const newGroupIds = await reconcileRequiredPairLedgers({
    tx: args.tx,
    currency: args.currency,
    currencyCode: args.currencyCode,
    pairs: args.pairs,
    allowMixedCurrency: args.allowMixedCurrency,
  })
  const all = [
    ...new Set([
      ...args.oldPairGroups,
      ...newGroupIds,
      ...(args.pendingGroupIds ?? []),
    ]),
  ]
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
  const pendingPairs = await getPendingRequiredPairsForStoredExpense({
    client: args.client,
    expense: snapshot.expense,
    participants: snapshot.participants,
  })
  const allGroupIds = [
    ...new Set([
      ...pairGroupIds,
      ...pendingPairs.map((pair) => pair.pendingFriendGroupId),
    ]),
  ]
  return { pairGroupIds: allGroupIds, pairs }
}
