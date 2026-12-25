import { TRPCError } from '@trpc/server'

import { GroupMemberStatus, GroupType, prisma, type Prisma } from '@spliit/db'
import { getBalances, type BalanceExpense } from '@spliit/domain'

import { getActivitiesForLedger } from '../activities'
import { narrowCategoryId, resolveCategory } from '../expenses/helpers'
import { toBalanceExpense } from '../selects/balance-expense'
import {
  requireActiveSharedExpenseAccess,
  sharedExpenseParticipantSelect,
  sharedParticipantDisplay,
} from './access'
import { SHARED_EXPENSE_ACTIVITY_FEED_LIMIT } from './activity'
import { parseSharedExpenseFxSnapshots } from './fx'
import {
  collectPendingFriendGroupIds,
  isPendingSharedParticipant,
  loadPendingPublicDisplays,
  resolvePendingPublicName,
  type PendingPublicDisplayByGroupId,
} from './pending-public-display'
import {
  resolveShareableFriendFromGroup,
  shareableFriendGroupSelect,
  type ShareableFriend,
} from './shareable-friends'

export type { ShareableFriend } from './shareable-friends'

async function loadVisiblePendingGroupIds(
  accountId: string,
  groupIds: readonly string[],
): Promise<Set<string>> {
  if (groupIds.length === 0) return new Set()
  const memberships = await prisma.groupMember.findMany({
    where: {
      accountId,
      status: GroupMemberStatus.ACTIVE,
      groupId: { in: [...new Set(groupIds)] },
      group: { groupType: GroupType.FRIEND },
    },
    select: { groupId: true },
  })
  return new Set(memberships.map((membership) => membership.groupId))
}

function visiblePendingFriendGroupId(
  groupId: string | null | undefined,
  visiblePendingGroupIds: ReadonlySet<string>,
): string | null {
  return groupId && visiblePendingGroupIds.has(groupId) ? groupId : null
}

function sharedParticipantOutput(
  participant: {
    accountId: string | null
    removedAt: Date | null
    pendingFriendGroupId?: string | null
    account: { id: string; name: string; image: string | null } | null
    ledgerParticipant: { displayName: string | null }
  },
  pendingDisplayByGroupId: PendingPublicDisplayByGroupId,
  visiblePendingGroupIds: ReadonlySet<string>,
) {
  const display = sharedParticipantDisplay(participant)
  const pending = isPendingSharedParticipant(participant)
  const name = pending
    ? resolvePendingPublicName(
        pendingDisplayByGroupId,
        participant.pendingFriendGroupId,
        participant.ledgerParticipant.displayName,
        participant.account?.name,
      )
    : display.name
  return {
    ...display,
    name,
    pending,
    pendingFriendGroupId: visiblePendingFriendGroupId(
      participant.pendingFriendGroupId,
      visiblePendingGroupIds,
    ),
  }
}

export async function listShareableFriends(accountId: string): Promise<{
  friends: ShareableFriend[]
}> {
  const memberships = await prisma.groupMember.findMany({
    where: {
      accountId,
      status: GroupMemberStatus.ACTIVE,
      group: {
        groupType: GroupType.FRIEND,
        archived: false,
        scheduledDeletionAt: null,
      },
    },
    select: {
      group: { select: shareableFriendGroupSelect },
    },
    orderBy: [{ createdAt: 'asc' }, { groupId: 'asc' }],
  })

  const now = new Date()
  const friends: ShareableFriend[] = []
  const seen = new Set<string>()
  for (const membership of memberships) {
    const friend = resolveShareableFriendFromGroup(
      membership.group,
      accountId,
      now,
    )
    if (!friend) continue
    const key = friend.pending
      ? `pending:${friend.friendGroupId}`
      : `active:${friend.currencyCode ?? ''}:${friend.currency}:${friend.accountId}`
    if (seen.has(key)) continue
    seen.add(key)
    // The picker is scoped to the caller's own active friend ledgers, so it
    // may use the authorized picker label (including real email fallback for
    // unlabeled pending invites) to distinguish invites.
    friends.push({ ...friend, name: friend.pickerName })
  }

  friends.sort(
    (a, b) =>
      (a.currencyCode ?? '').localeCompare(b.currencyCode ?? '') ||
      a.currency.localeCompare(b.currency) ||
      a.name.localeCompare(b.name) ||
      (a.accountId ?? '').localeCompare(b.accountId ?? '') ||
      a.friendGroupId.localeCompare(b.friendGroupId),
  )

  return { friends }
}

function toPublicExpense<
  T extends {
    categoryId: string
    fileImportSource?: { provider: string } | null
  },
>(row: T) {
  const { fileImportSource, ...rest } = row
  return {
    ...rest,
    originType: fileImportSource?.provider ?? null,
    categoryId: narrowCategoryId(row.categoryId),
    category: resolveCategory(row.categoryId),
    recurringSeriesId: null,
    recurringSeries: null,
    recurrence: null,
    recurrenceSequence: null,
    previousExpenseId: null,
    nextExpenseId: null,
  }
}

export async function getSharedExpenseDetails(args: {
  sharedExpenseId: string
  accountId: string
}) {
  await requireActiveSharedExpenseAccess({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
  })
  const sharedExpense = await prisma.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: {
      id: true,
      ledgerId: true,
      expenseId: true,
      createdByAccountId: true,
      fxSnapshots: true,
      ledger: { select: { currency: true, currencyCode: true } },
      participants: {
        select: sharedExpenseParticipantSelect,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    },
  })
  if (!sharedExpense) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense not found',
    })
  }
  const isActive = sharedExpense.participants.some(
    (participant) =>
      participant.accountId === args.accountId &&
      participant.removedAt === null,
  )
  if (!isActive) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense not found',
    })
  }
  const [pendingDisplayByGroupId, visiblePendingGroupIds] = await Promise.all([
    loadPendingPublicDisplays(
      prisma,
      collectPendingFriendGroupIds(sharedExpense.participants),
    ),
    loadVisiblePendingGroupIds(
      args.accountId,
      collectPendingFriendGroupIds(sharedExpense.participants),
    ),
  ])

  const activities = sharedExpense.expenseId
    ? (
        await getActivitiesForLedger(sharedExpense.ledgerId, {
          length: SHARED_EXPENSE_ACTIVITY_FEED_LIMIT,
        })
      ).map((activity) => ({
        ...activity,
        expense: activity.expense ?? null,
      }))
    : []

  let expense = null
  if (sharedExpense.expenseId) {
    const row = await prisma.expense.findFirst({
      where: { id: sharedExpense.expenseId, ledgerId: sharedExpense.ledgerId },
      include: {
        paidByList: { include: { ledgerParticipant: true } },
        paidFor: true,
        documents: true,
        recurringSeries: true,
        fileImportSource: { select: { provider: true } },
        items: { include: { paidFor: true } },
        itemizedRemainder: { include: { paidFor: true } },
      },
    })
    if (!row) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Shared expense not found',
      })
    }
    expense = {
      ...toPublicExpense(row),
      permissions: {
        canEdit: true,
        canDelete: true,
        canManageRecurrence: false,
      },
    }
  }

  return {
    sharedExpense: {
      id: sharedExpense.id,
      ledgerId: sharedExpense.ledgerId,
      expenseId: sharedExpense.expenseId,
      currency: sharedExpense.ledger.currency,
      currencyCode: sharedExpense.ledger.currencyCode ?? null,
      createdByAccountId: sharedExpense.createdByAccountId ?? null,
      isDraft: sharedExpense.expenseId === null,
      canEdit: isActive,
      canDelete: isActive,
      fxSnapshots: parseSharedExpenseFxSnapshots(sharedExpense.fxSnapshots),
      participants: sharedExpense.participants.map((participant) => ({
        id: participant.ledgerParticipantId,
        ...sharedParticipantOutput(
          participant,
          pendingDisplayByGroupId,
          visiblePendingGroupIds,
        ),
      })),
      expense,
      activities,
    },
  }
}

const sharedListExpenseSelect = {
  id: true,
  title: true,
  amount: true,
  expenseDate: true,
  expenseTimeZone: true,
  categoryId: true,
  splitMode: true,
  paidBySplitMode: true,
  originalAmount: true,
  originalCurrency: true,
  conversionRate: true,
  conversionSource: true,
  createdAt: true,
  paidByList: { select: { ledgerParticipantId: true, shares: true } },
  paidFor: { select: { ledgerParticipantId: true, shares: true } },
  items: {
    select: {
      amount: true,
      splitMode: true,
      paidFor: { select: { ledgerParticipantId: true, shares: true } },
    },
  },
  itemizedRemainder: {
    select: {
      splitMode: true,
      allocationMode: true,
      paidFor: { select: { ledgerParticipantId: true, shares: true } },
    },
  },
} satisfies Prisma.ExpenseSelect

export async function listSharedExpensesForFriend(args: {
  accountId: string
  friendAccountId: string
}) {
  if (args.accountId === args.friendAccountId) {
    return { sharedExpenses: [] }
  }
  const rows = await prisma.sharedExpense.findMany({
    where: {
      expenseId: { not: null },
      AND: [
        {
          participants: {
            some: { accountId: args.accountId, removedAt: null },
          },
        },
        {
          participants: {
            some: { accountId: args.friendAccountId, removedAt: null },
          },
        },
      ],
    },
    select: {
      id: true,
      ledger: { select: { currency: true, currencyCode: true } },
      participants: {
        select: sharedExpenseParticipantSelect,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
      expense: { select: sharedListExpenseSelect },
    },
  })
  const [pendingDisplayByGroupId, visiblePendingGroupIds] = await Promise.all([
    loadPendingPublicDisplays(
      prisma,
      collectPendingFriendGroupIds(rows.flatMap((row) => row.participants)),
    ),
    loadVisiblePendingGroupIds(
      args.accountId,
      collectPendingFriendGroupIds(rows.flatMap((row) => row.participants)),
    ),
  ])

  const items = rows.flatMap((row) => {
    if (!row.expense) return []
    const expense = row.expense
    const participantById = new Map(
      row.participants.map((participant) => [
        participant.ledgerParticipantId,
        participant,
      ]),
    )
    const callerParticipantId =
      row.participants.find(
        (participant) =>
          participant.accountId === args.accountId &&
          participant.removedAt === null,
      )?.ledgerParticipantId ?? null

    const toShare = (share: {
      ledgerParticipantId: string
      shares: number
    }) => {
      const participant = participantById.get(share.ledgerParticipantId)
      const output = participant
        ? sharedParticipantOutput(
            participant,
            pendingDisplayByGroupId,
            visiblePendingGroupIds,
          )
        : {
            accountId: null,
            name: '',
            image: null,
            removed: false,
            pending: false,
            pendingFriendGroupId: null,
          }
      return {
        ledgerParticipant: {
          id: share.ledgerParticipantId,
          name: output.name,
          account: participant?.account
            ? {
                id: participant.account.id,
                name: participant.account.name,
                image: participant.account.image ?? null,
              }
            : null,
          removed: output.removed,
          pending: output.pending,
          pendingFriendGroupId: output.pendingFriendGroupId,
        },
        shares: share.shares,
      }
    }

    const balanceExpense: BalanceExpense = toBalanceExpense({
      ...expense,
      ledgerId: '',
    })
    const balances = getBalances([balanceExpense])
    const yourShare = callerParticipantId
      ? (balances[callerParticipantId]?.paidFor ?? 0)
      : undefined

    return [
      {
        id: row.id,
        title: expense.title,
        amount: expense.amount,
        expenseDate: expense.expenseDate,
        expenseTimeZone: expense.expenseTimeZone,
        categoryId: narrowCategoryId(expense.categoryId),
        currency: row.ledger.currency,
        currencyCode: row.ledger.currencyCode ?? null,
        paidByList: expense.paidByList.map(toShare),
        paidFor: expense.paidFor.map(toShare),
        participants: row.participants.map((participant) => ({
          id: participant.ledgerParticipantId,
          ...sharedParticipantOutput(
            participant,
            pendingDisplayByGroupId,
            visiblePendingGroupIds,
          ),
        })),
        ...(yourShare !== undefined ? { yourShare } : {}),
        _sort: {
          expenseDate: expense.expenseDate.getTime(),
          createdAt: expense.createdAt.getTime(),
          id: row.id,
        },
      },
    ]
  })

  items.sort(
    (a, b) =>
      b._sort.expenseDate - a._sort.expenseDate ||
      b._sort.createdAt - a._sort.createdAt ||
      b._sort.id.localeCompare(a._sort.id),
  )
  return {
    sharedExpenses: items.map(({ _sort, ...item }) => item),
  }
}
