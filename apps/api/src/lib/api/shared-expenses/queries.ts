import { TRPCError } from '@trpc/server'

import { GroupMemberStatus, GroupType, prisma, type Prisma } from '@spliit/db'
import { getBalances, type BalanceExpense } from '@spliit/domain'

import { narrowCategoryId, resolveCategory } from '../expenses/helpers'
import { toBalanceExpense } from '../selects/balance-expense'
import {
  requireActiveSharedExpenseAccess,
  sharedExpenseParticipantSelect,
  sharedParticipantDisplay,
} from './access'

export type ShareableFriend = {
  accountId: string
  name: string
  image: string | null
  friendGroupId: string
}

export async function listShareableFriends(accountId: string): Promise<{
  groups: Array<{
    currency: string
    currencyCode: string | null
    friends: ShareableFriend[]
  }>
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
      group: {
        select: {
          id: true,
          ledger: { select: { currency: true, currencyCode: true } },
          members: {
            where: { status: GroupMemberStatus.ACTIVE },
            select: {
              accountId: true,
              account: {
                select: { id: true, name: true, image: true },
              },
            },
            orderBy: [{ joinedAt: 'asc' }, { createdAt: 'asc' }],
          },
        },
      },
    },
    orderBy: [{ createdAt: 'asc' }, { groupId: 'asc' }],
  })

  const groupsByCurrency = new Map<
    string,
    {
      currency: string
      currencyCode: string | null
      friends: ShareableFriend[]
      seenAccounts: Set<string>
    }
  >()
  for (const membership of memberships) {
    const group = membership.group
    const peer = group.members.find(
      (member) => member.accountId !== accountId && member.account != null,
    )
    if (!peer?.account) continue
    const currency = group.ledger.currency
    const currencyCode = group.ledger.currencyCode ?? null
    const key = `${currencyCode ?? ''}:${currency}`
    const bucket = groupsByCurrency.get(key) ?? {
      currency,
      currencyCode,
      friends: [],
      seenAccounts: new Set<string>(),
    }
    if (!bucket.seenAccounts.has(peer.accountId)) {
      bucket.seenAccounts.add(peer.accountId)
      bucket.friends.push({
        accountId: peer.accountId,
        name: peer.account.name,
        image: peer.account.image ?? null,
        friendGroupId: group.id,
      })
    }
    groupsByCurrency.set(key, bucket)
  }

  return {
    groups: [...groupsByCurrency.values()]
      .map(({ seenAccounts: _seenAccounts, ...group }) => ({
        ...group,
        friends: [...group.friends].sort(
          (a, b) =>
            a.name.localeCompare(b.name) ||
            a.accountId.localeCompare(b.accountId),
        ),
      }))
      .sort(
        (a, b) =>
          (a.currencyCode ?? '').localeCompare(b.currencyCode ?? '') ||
          a.currency.localeCompare(b.currency),
      ),
  }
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
      participants: sharedExpense.participants.map((participant) => ({
        id: participant.ledgerParticipantId,
        ...sharedParticipantDisplay(participant),
      })),
      expense,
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
      const display = participant
        ? sharedParticipantDisplay(participant)
        : {
            accountId: null,
            name: '',
            image: null,
            removed: false,
          }
      return {
        ledgerParticipant: {
          id: share.ledgerParticipantId,
          name: display.name,
          account: participant?.account
            ? {
                id: participant.account.id,
                name: participant.account.name,
                image: participant.account.image ?? null,
              }
            : null,
          removed: display.removed,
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
          ...sharedParticipantDisplay(participant),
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
