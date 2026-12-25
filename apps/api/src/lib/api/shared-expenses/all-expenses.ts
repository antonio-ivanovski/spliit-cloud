import { TRPCError } from '@trpc/server'

import {
  GroupInvitationStatus,
  GroupMemberStatus,
  GroupType,
  prisma,
  type Prisma,
} from '@spliit/db'
import { getBalances, type BalanceExpense } from '@spliit/domain'

import { narrowCategoryId } from '../expenses/helpers'
import {
  balanceExpenseSelect,
  toBalanceExpense,
} from '../selects/balance-expense'
import {
  sharedExpenseParticipantSelect,
  sharedParticipantDisplay,
} from './access'
import {
  pendingFriendPublicDisplay,
  resolvePendingFriendPublicName,
  type PendingFriendPublicDisplay,
} from './shareable-friends'

export type SharedExpenseListSortBy = 'expenseDate' | 'createdAt' | 'amount'
export type SharedExpenseListSortDir = 'asc' | 'desc'

export type ListSharedExpensesArgs = {
  accountId: string
  cursor?: string
  limit?: number
  query?: string
  friendGroupId?: string
  sortBy?: SharedExpenseListSortBy
  sortDir?: SharedExpenseListSortDir
}

export type SharedExpenseListShare = {
  ledgerParticipant: {
    id: string
    name: string
    account: {
      id: string
      name: string
      image: string | null
    } | null
    removed: boolean
    pending: boolean
    pendingFriendGroupId: string | null
  }
  shares: number
}

export type SharedExpenseListParticipant = {
  id: string
  accountId: string | null
  name: string
  image: string | null
  removed: boolean
  pending: boolean
  pendingFriendGroupId: string | null
}

export type SharedExpenseListItem = {
  id: string
  expenseId: string
  title: string
  amount: number
  expenseDate: Date
  expenseTimeZone: string
  createdAt: Date
  categoryId: ReturnType<typeof narrowCategoryId>
  currency: string
  currencyCode: string | null
  originalAmount: number | null
  originalCurrency: string | null
  conversionRate: number | null
  conversionSource: string | null
  paidByList: SharedExpenseListShare[]
  paidFor: SharedExpenseListShare[]
  participants: SharedExpenseListParticipant[]
  yourShare?: number
}

export type ListSharedExpensesResult = {
  sharedExpenses: SharedExpenseListItem[]
  hasMore: boolean
  nextCursor: string | null
}

function isPendingSharedParticipant(participant: {
  pendingFriendGroupId?: string | null
  accountId: string | null
  removedAt: Date | null
}): boolean {
  return (
    participant.pendingFriendGroupId != null &&
    participant.accountId == null &&
    participant.removedAt == null
  )
}

const sharedExpenseListSelect = {
  ...balanceExpenseSelect,
  title: true,
  sharedExpense: {
    select: {
      id: true,
      ledger: { select: { currency: true, currencyCode: true } },
      participants: {
        select: sharedExpenseParticipantSelect,
        orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
      },
    },
  },
} satisfies Prisma.ExpenseSelect

type SharedExpenseListExpenseRow = Prisma.ExpenseGetPayload<{
  select: typeof sharedExpenseListSelect
}>

type SharedExpenseListCursor = {
  sortBy: SharedExpenseListSortBy
  sortDir: SharedExpenseListSortDir
  value: string | number
  id: string
  createdAt?: string
}

function encodeCursor(value: SharedExpenseListCursor): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function decodeCursor(value: string): SharedExpenseListCursor | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(value, 'base64url').toString(),
    ) as Partial<SharedExpenseListCursor>
    if (
      (parsed.sortBy !== 'expenseDate' &&
        parsed.sortBy !== 'createdAt' &&
        parsed.sortBy !== 'amount') ||
      (parsed.sortDir !== 'asc' && parsed.sortDir !== 'desc') ||
      parsed.value === undefined ||
      typeof parsed.id !== 'string' ||
      parsed.id.length === 0
    ) {
      return null
    }
    if (parsed.sortBy === 'expenseDate') {
      if (typeof parsed.value !== 'string') return null
      if (
        typeof parsed.createdAt !== 'string' ||
        Number.isNaN(new Date(parsed.value).getTime()) ||
        Number.isNaN(new Date(parsed.createdAt).getTime())
      ) {
        return null
      }
    } else if (parsed.sortBy === 'createdAt') {
      if (
        typeof parsed.value !== 'string' ||
        Number.isNaN(new Date(parsed.value).getTime())
      ) {
        return null
      }
    } else if (
      typeof parsed.value !== 'number' ||
      !Number.isFinite(parsed.value)
    ) {
      return null
    }
    return parsed as SharedExpenseListCursor
  } catch {
    return null
  }
}

function cursorWhere(
  cursor: SharedExpenseListCursor,
): Prisma.ExpenseWhereInput {
  const direction = cursor.sortDir === 'desc' ? 'lt' : 'gt'
  if (cursor.sortBy === 'expenseDate') {
    const expenseDate = new Date(String(cursor.value))
    const createdAt = new Date(cursor.createdAt ?? String(cursor.value))
    return {
      OR: [
        { expenseDate: { [direction]: expenseDate } },
        { expenseDate, createdAt: { lt: createdAt } },
        { expenseDate, createdAt, id: { lt: cursor.id } },
      ],
    } as Prisma.ExpenseWhereInput
  }
  if (cursor.sortBy === 'createdAt') {
    const createdAt = new Date(String(cursor.value))
    return {
      OR: [
        { createdAt: { [direction]: createdAt } },
        { createdAt, id: { lt: cursor.id } },
      ],
    } as Prisma.ExpenseWhereInput
  }
  const amount = Number(cursor.value)
  return {
    OR: [
      { amount: { [direction]: amount } },
      { amount, id: { lt: cursor.id } },
    ],
  } as Prisma.ExpenseWhereInput
}

async function resolveFriendScope(accountId: string, friendGroupId: string) {
  const group = await prisma.group.findUnique({
    where: { id: friendGroupId },
    select: {
      id: true,
      groupType: true,
      members: {
        where: { status: GroupMemberStatus.ACTIVE },
        select: { accountId: true },
      },
    },
  })
  if (!group || group.groupType !== GroupType.FRIEND) return null
  if (!group.members.some((member) => member.accountId === accountId)) {
    return null
  }
  return {
    groupId: group.id,
    peerAccountIds: group.members
      .filter((member) => member.accountId !== accountId)
      .map((member) => member.accountId),
  }
}

async function loadCallerFriendGroupIds(accountId: string): Promise<string[]> {
  const memberships = await prisma.groupMember.findMany({
    where: {
      accountId,
      status: GroupMemberStatus.ACTIVE,
      group: { groupType: GroupType.FRIEND },
    },
    select: { groupId: true },
  })
  return memberships.map((membership) => membership.groupId)
}

async function loadPendingParticipantDisplayNames(
  groupIds: string[],
): Promise<Map<string, PendingFriendPublicDisplay>> {
  const displayByGroupId = new Map<string, PendingFriendPublicDisplay>()
  if (groupIds.length === 0) return displayByGroupId
  const groups = await prisma.group.findMany({
    where: { id: { in: groupIds } },
    select: {
      id: true,
      invitations: {
        where: {
          status: GroupInvitationStatus.PENDING,
          ledgerParticipantId: { not: null },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 1,
        select: { type: true, email: true, temporaryName: true, label: true },
      },
    },
  })
  for (const group of groups) {
    const invitation = group.invitations[0]
    if (!invitation) continue
    displayByGroupId.set(group.id, pendingFriendPublicDisplay(invitation))
  }
  return displayByGroupId
}

function buildSharedExpenseScopeWhere(args: {
  accountId: string
  friendScope: { groupId: string; peerAccountIds: string[] } | null
}): Prisma.SharedExpenseWhereInput {
  if (args.friendScope) {
    const { groupId, peerAccountIds } = args.friendScope
    const otherParticipantClauses: Prisma.SharedExpenseParticipantWhereInput[] =
      [{ pendingFriendGroupId: groupId, accountId: null, removedAt: null }]
    if (peerAccountIds.length > 0) {
      otherParticipantClauses.unshift({
        accountId: { in: peerAccountIds },
        removedAt: null,
      })
    }
    return {
      expenseId: { not: null },
      AND: [
        {
          participants: {
            some: { accountId: args.accountId, removedAt: null },
          },
        },
        {
          participants: {
            some: { OR: otherParticipantClauses },
          },
        },
      ],
    }
  }

  // Every shared expense is listed only for an active participant; pending
  // friend group ownership never broadens visibility beyond participation.
  return {
    expenseId: { not: null },
    participants: {
      some: { accountId: args.accountId, removedAt: null },
    },
  }
}

function buildOrderBy(
  sortBy: SharedExpenseListSortBy,
  sortDir: SharedExpenseListSortDir,
): Prisma.ExpenseOrderByWithRelationInput[] {
  if (sortBy === 'expenseDate') {
    return [{ expenseDate: sortDir }, { createdAt: 'desc' }, { id: 'desc' }]
  }
  if (sortBy === 'createdAt') {
    return [{ createdAt: sortDir }, { id: 'desc' }]
  }
  return [{ amount: sortDir }, { id: 'desc' }]
}

function visiblePendingFriendGroupId(
  participant: { pendingFriendGroupId?: string | null } | undefined,
  visiblePendingGroupIds: ReadonlySet<string>,
): string | null {
  const groupId = participant?.pendingFriendGroupId ?? null
  return groupId && visiblePendingGroupIds.has(groupId) ? groupId : null
}

function mapSharedExpenseRow(args: {
  row: SharedExpenseListExpenseRow
  accountId: string
  pendingDisplayByGroupId: ReadonlyMap<string, PendingFriendPublicDisplay>
  visiblePendingGroupIds: ReadonlySet<string>
}): ListSharedExpensesResult['sharedExpenses'][number] | null {
  const { row, accountId, pendingDisplayByGroupId, visiblePendingGroupIds } =
    args
  const sharedExpense = row.sharedExpense
  if (!sharedExpense) return null

  const displayForParticipant = (
    participant: NonNullable<typeof sharedExpense>['participants'][number],
  ) => {
    const display = sharedParticipantDisplay(participant)
    const pending = isPendingSharedParticipant(participant)
    if (!pending || participant.account?.name?.trim()) return display
    const pendingDisplay = participant.pendingFriendGroupId
      ? pendingDisplayByGroupId.get(participant.pendingFriendGroupId)
      : undefined
    return {
      ...display,
      name: resolvePendingFriendPublicName(
        pendingDisplay,
        participant.ledgerParticipant.displayName,
      ),
    }
  }

  const participantById = new Map(
    sharedExpense.participants.map((participant) => [
      participant.ledgerParticipantId,
      participant,
    ]),
  )
  const callerParticipantId =
    sharedExpense.participants.find(
      (participant) =>
        participant.accountId === accountId && participant.removedAt === null,
    )?.ledgerParticipantId ?? null

  const toShare = (share: { ledgerParticipantId: string; shares: number }) => {
    const participant = participantById.get(share.ledgerParticipantId)
    const display = participant
      ? displayForParticipant(participant)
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
        pending: participant ? isPendingSharedParticipant(participant) : false,
        pendingFriendGroupId: visiblePendingFriendGroupId(
          participant,
          visiblePendingGroupIds,
        ),
      },
      shares: share.shares,
    }
  }

  const balanceExpense: BalanceExpense = toBalanceExpense(row)
  const balances = getBalances([balanceExpense])
  const yourShare = callerParticipantId
    ? (balances[callerParticipantId]?.paidFor ?? 0)
    : undefined

  return {
    id: sharedExpense.id,
    expenseId: row.id,
    title: row.title,
    amount: row.amount,
    expenseDate: row.expenseDate,
    expenseTimeZone: row.expenseTimeZone,
    createdAt: row.createdAt,
    categoryId: narrowCategoryId(row.categoryId),
    currency: sharedExpense.ledger.currency,
    currencyCode: sharedExpense.ledger.currencyCode ?? null,
    originalAmount: row.originalAmount ?? null,
    originalCurrency: row.originalCurrency ?? null,
    conversionRate: row.conversionRate ?? null,
    conversionSource: row.conversionSource ?? null,
    paidByList: row.paidByList.map(toShare),
    paidFor: row.paidFor.map(toShare),
    participants: sharedExpense.participants.map((participant) => ({
      id: participant.ledgerParticipantId,
      ...displayForParticipant(participant),
      pending: isPendingSharedParticipant(participant),
      pendingFriendGroupId: visiblePendingFriendGroupId(
        participant,
        visiblePendingGroupIds,
      ),
    })),
    ...(yourShare !== undefined ? { yourShare } : {}),
  }
}

export async function listSharedExpenses(
  args: ListSharedExpensesArgs,
): Promise<ListSharedExpensesResult> {
  const empty: ListSharedExpensesResult = {
    sharedExpenses: [],
    hasMore: false,
    nextCursor: null,
  }
  const sortBy = args.sortBy ?? 'expenseDate'
  const sortDir = args.sortDir ?? 'desc'
  const limit = Math.min(Math.max(args.limit ?? 20, 1), 50)

  let friendScope: { groupId: string; peerAccountIds: string[] } | null = null
  if (args.friendGroupId) {
    friendScope = await resolveFriendScope(args.accountId, args.friendGroupId)
    if (!friendScope) return empty
  }
  const callerFriendGroupIds = await loadCallerFriendGroupIds(args.accountId)
  const visiblePendingGroupIds = new Set(callerFriendGroupIds)
  if (friendScope) visiblePendingGroupIds.add(friendScope.groupId)

  const sharedWhere = buildSharedExpenseScopeWhere({
    accountId: args.accountId,
    friendScope,
  })

  const andFilters: Prisma.ExpenseWhereInput[] = []
  const query = args.query?.trim()
  if (query) {
    andFilters.push({
      title: { contains: query, mode: 'insensitive' },
    })
  }

  let cursor: SharedExpenseListCursor | null = null
  if (args.cursor) {
    cursor = decodeCursor(args.cursor)
    if (!cursor) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Invalid shared expense cursor',
      })
    }
    if (cursor.sortBy !== sortBy || cursor.sortDir !== sortDir) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Invalid shared expense cursor',
      })
    }
    andFilters.push(cursorWhere(cursor))
  }

  let where: Prisma.ExpenseWhereInput = {
    sharedExpense: { is: sharedWhere },
  }
  if (andFilters.length > 0) {
    where = { AND: [where, ...andFilters] }
  }

  const rows = await prisma.expense.findMany({
    where,
    select: sharedExpenseListSelect,
    orderBy: buildOrderBy(sortBy, sortDir),
    take: limit + 1,
  })
  const hasMore = rows.length > limit
  const page = rows.slice(0, limit)
  const pendingGroupIds = [
    ...new Set(
      page.flatMap((row) =>
        (row.sharedExpense?.participants ?? []).flatMap((participant) =>
          participant.pendingFriendGroupId &&
          participant.accountId == null &&
          participant.removedAt == null
            ? [participant.pendingFriendGroupId]
            : [],
        ),
      ),
    ),
  ]
  const pendingDisplayByGroupId =
    await loadPendingParticipantDisplayNames(pendingGroupIds)
  const sharedExpenses = page.flatMap((row) => {
    const mapped = mapSharedExpenseRow({
      row,
      accountId: args.accountId,
      pendingDisplayByGroupId,
      visiblePendingGroupIds,
    })
    return mapped ? [mapped] : []
  })
  const last = page.at(-1)
  const nextCursor =
    hasMore && last
      ? encodeCursor({
          sortBy,
          sortDir,
          value:
            sortBy === 'amount'
              ? last.amount
              : sortBy === 'expenseDate'
                ? last.expenseDate.toISOString()
                : last.createdAt.toISOString(),
          id: last.id,
          ...(sortBy === 'expenseDate'
            ? { createdAt: last.createdAt.toISOString() }
            : {}),
        })
      : null

  return { sharedExpenses, hasMore, nextCursor }
}
