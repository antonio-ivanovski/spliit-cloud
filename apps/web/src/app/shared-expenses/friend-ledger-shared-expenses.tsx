import { useCallback, useMemo } from 'react'
import { z } from 'zod'

import { getBalances } from '@/lib/balances'
import {
  isSharedExpenseAccessDeniedError,
  useOfflineSharedExpenses,
} from '@/lib/offline/read-hooks'
import { useOnlineStatus } from '@/lib/use-online-status'
import { trpc } from '@/trpc/client'
import {
  categoryIdSchema,
  expandCategorySelection,
  isSettlementCategory,
} from '@spliit/domain'

import type { SharedExpenseListItem } from './shared-expense-list-card'

export const SHARED_EXPENSES_PAGE_SIZE = 20

export type SharedExpenseSortBy = 'expenseDate' | 'createdAt' | 'amount'
export type SharedExpenseSortDir = 'asc' | 'desc'
export type SharedExpenseMatchMode = 'any' | 'all' | 'exact'

export type SharedExpenseFilters = {
  hideSettlements: boolean
  query?: string
  categories: string[]
  paidBy: string[]
  paidByMatch: SharedExpenseMatchMode
  paidFor: string[]
  paidForMatch: SharedExpenseMatchMode
  dateFrom?: Date
  dateTo?: Date
  minAmount?: number
  maxAmount?: number
  currencies: string[]
}

export type GroupExpenseFilterParticipant = {
  id: string
  name?: string
  account?: { id: string } | null
  pending?: boolean
}

export type GroupExpenseFilterContext = {
  id: string
  participants: ReadonlyArray<GroupExpenseFilterParticipant>
}

type SharedParticipantIdentity = {
  accountId: string | null
  pending: boolean
  pendingFriendGroupId: string | null
  name: string
}

function selectedGroupParticipantMatchesSide(args: {
  selected: GroupExpenseFilterParticipant
  side: SharedParticipantIdentity
  groupId: string
}): boolean {
  const { selected, side, groupId } = args
  if (selected.account?.id) return side.accountId === selected.account.id
  if (selected.pending) {
    if (side.pendingFriendGroupId != null) {
      return side.pendingFriendGroupId === groupId && side.accountId == null
    }
    return (
      side.pending &&
      side.accountId == null &&
      selected.name != null &&
      selected.name.trim().toLocaleLowerCase() ===
        side.name.trim().toLocaleLowerCase()
    )
  }
  return selected.name != null && selected.name === side.name
}

function sharedSideParticipants(
  expense: SharedExpenseListItem,
  sides: SharedExpenseListItem['paidByList'],
): SharedParticipantIdentity[] {
  const participantsById = new Map(
    expense.participants.map((participant) => [participant.id, participant]),
  )
  return sides.map((side) => {
    const participant = participantsById.get(side.ledgerParticipant.id)
    if (participant) {
      return {
        accountId: participant.accountId,
        pending: participant.pending,
        pendingFriendGroupId: participant.pendingFriendGroupId,
        name: participant.name,
      }
    }
    return {
      accountId: side.ledgerParticipant.account?.id ?? null,
      pending: side.ledgerParticipant.pending,
      pendingFriendGroupId: side.ledgerParticipant.pendingFriendGroupId,
      name: side.ledgerParticipant.name,
    }
  })
}

function sharedRelationMatches(args: {
  expense: SharedExpenseListItem
  sides: SharedExpenseListItem['paidByList']
  selectedIds: string[]
  match: SharedExpenseMatchMode
  groupParticipantsById: ReadonlyMap<string, GroupExpenseFilterParticipant>
  groupId: string
}): boolean {
  const { expense, sides, selectedIds, match, groupParticipantsById, groupId } =
    args
  if (selectedIds.length === 0) return true
  const selected = selectedIds.map((id) => groupParticipantsById.get(id))
  if (selected.some((participant) => participant === undefined)) return false
  const selectedParticipants = selected as GroupExpenseFilterParticipant[]
  const sideParticipants = sharedSideParticipants(expense, sides)
  const sideMatchesSelected = (side: SharedParticipantIdentity) =>
    selectedParticipants.some((participant) =>
      selectedGroupParticipantMatchesSide({
        selected: participant,
        side,
        groupId,
      }),
    )
  if (match === 'any') return sideParticipants.some(sideMatchesSelected)
  const allSelectedPresent = selectedParticipants.every((participant) =>
    sideParticipants.some((side) =>
      selectedGroupParticipantMatchesSide({
        selected: participant,
        side,
        groupId,
      }),
    ),
  )
  if (match === 'all') return allSelectedPresent
  return allSelectedPresent && sideParticipants.every(sideMatchesSelected)
}

export function filterSharedExpenses(args: {
  expenses: ReadonlyArray<SharedExpenseListItem>
  filters: SharedExpenseFilters
  group: GroupExpenseFilterContext | null | undefined
}): SharedExpenseListItem[] {
  const { expenses, filters, group } = args
  const expandedCategories =
    filters.categories.length > 0
      ? expandCategorySelection(filters.categories)
      : []
  const categoryFilter: readonly string[] =
    expandedCategories.length > 0 ? expandedCategories : filters.categories
  const groupParticipantsById = new Map(
    (group?.participants ?? []).map((participant) => [
      participant.id,
      participant,
    ]),
  )
  const dateFrom = filters.dateFrom?.getTime()
  const dateTo = filters.dateTo?.getTime()
  const query = filters.query?.trim().toLocaleLowerCase()

  return expenses.filter((expense) => {
    if (query && !expense.title.toLocaleLowerCase().includes(query)) {
      return false
    }
    if (filters.hideSettlements && isSettlementCategory(expense.categoryId)) {
      return false
    }
    if (
      categoryFilter.length > 0 &&
      !categoryFilter.includes(expense.categoryId)
    ) {
      return false
    }
    const expenseTime = new Date(expense.expenseDate).getTime()
    if (dateFrom !== undefined && expenseTime < dateFrom) return false
    if (dateTo !== undefined && expenseTime > dateTo) return false
    if (filters.minAmount !== undefined && expense.amount < filters.minAmount) {
      return false
    }
    if (filters.maxAmount !== undefined && expense.amount > filters.maxAmount) {
      return false
    }
    if (filters.currencies.length > 0) {
      if (
        !expense.originalCurrency ||
        !filters.currencies.includes(expense.originalCurrency)
      ) {
        return false
      }
    }
    if (group) {
      if (
        !sharedRelationMatches({
          expense,
          sides: expense.paidByList,
          selectedIds: filters.paidBy,
          match: filters.paidByMatch,
          groupParticipantsById,
          groupId: group.id,
        })
      ) {
        return false
      }
      if (
        !sharedRelationMatches({
          expense,
          sides: expense.paidFor,
          selectedIds: filters.paidFor,
          match: filters.paidForMatch,
          groupParticipantsById,
          groupId: group.id,
        })
      ) {
        return false
      }
    } else if (filters.paidBy.length > 0 || filters.paidFor.length > 0) {
      return false
    }
    return true
  })
}

type SortableTimelineKey = {
  id: string
  expenseDate: Date | string
  createdAt: Date | string
  amount: number
}

function timeValue(value: Date | string): number {
  const date = value instanceof Date ? value : new Date(value)
  const time = date.getTime()
  return Number.isNaN(time) ? 0 : time
}

function compareNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function compareSharedTimelineKeys(
  a: SortableTimelineKey,
  b: SortableTimelineKey,
  sortBy: SharedExpenseSortBy,
  sortDir: SharedExpenseSortDir,
): number {
  const direction = sortDir === 'desc' ? -1 : 1
  if (sortBy === 'expenseDate') {
    const primary =
      compareNumbers(timeValue(a.expenseDate), timeValue(b.expenseDate)) *
      direction
    if (primary !== 0) return primary
    const created = compareNumbers(
      timeValue(a.createdAt),
      timeValue(b.createdAt),
    )
    if (created !== 0) return -created
    return b.id.localeCompare(a.id)
  }
  if (sortBy === 'createdAt') {
    const primary =
      compareNumbers(timeValue(a.createdAt), timeValue(b.createdAt)) * direction
    if (primary !== 0) return primary
    return b.id.localeCompare(a.id)
  }
  const primary = compareNumbers(a.amount, b.amount) * direction
  if (primary !== 0) return primary
  return b.id.localeCompare(a.id)
}

const offlineSplitModeSchema = z.enum([
  'EVENLY',
  'BY_SHARES',
  'BY_PERCENTAGE',
  'BY_AMOUNT',
  'ITEMIZED',
])
const offlineAllocationModeSchema = z.enum(['CUSTOM', 'PROPORTIONAL'])
const offlineDateSchema = z.union([z.date(), z.string()])

const offlineShareSchema = z.object({
  ledgerParticipantId: z.string(),
  shares: z.number(),
})

const offlineSharedExpenseSchema = z.object({
  id: z.string(),
  expenseId: z.string().nullable().optional(),
  currency: z.string().default('$'),
  currencyCode: z.string().nullable().optional(),
  participants: z
    .array(
      z.object({
        id: z.string(),
        accountId: z.string().nullable().optional(),
        name: z.string().default(''),
        image: z.string().nullable().optional(),
        removed: z.boolean().optional(),
        pending: z.boolean().optional(),
      }),
    )
    .default([]),
  expense: z
    .object({
      id: z.string().optional(),
      title: z.string(),
      amount: z.number(),
      expenseDate: offlineDateSchema,
      expenseTimeZone: z.string().default('UTC'),
      createdAt: offlineDateSchema.optional(),
      categoryId: categoryIdSchema.catch('general'),
      splitMode: offlineSplitModeSchema.optional(),
      paidBySplitMode: offlineSplitModeSchema.optional(),
      originalAmount: z.number().nullable().optional(),
      originalCurrency: z.string().nullable().optional(),
      conversionRate: z.number().nullable().optional(),
      conversionSource: z
        .enum(['EXCHANGE', 'CUSTOM', 'EXACT'])
        .nullable()
        .optional(),
      paidByList: z.array(offlineShareSchema).default([]),
      paidFor: z.array(offlineShareSchema).default([]),
      items: z
        .array(
          z.object({
            amount: z.number(),
            splitMode: offlineSplitModeSchema.default('EVENLY'),
            paidFor: z.array(offlineShareSchema).default([]),
          }),
        )
        .default([]),
      itemizedRemainder: z
        .object({
          splitMode: offlineSplitModeSchema.default('EVENLY'),
          allocationMode: offlineAllocationModeSchema.default('PROPORTIONAL'),
          paidFor: z.array(offlineShareSchema).default([]),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
})

function toValidDate(value: Date | string): Date | null {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * Normalize account-authorized downloaded shared-expense details into the
 * timeline/list row shape. Requires the signed-in viewer to be an active
 * participant, drops drafts/records without a canonical expense, and never
 * exposes a pending friend group id (offline snapshots intentionally omit it).
 */
export function normalizeOfflineSharedExpenses(
  rawExpenses: readonly unknown[],
  viewerAccountId: string | null,
): SharedExpenseListItem[] {
  if (!viewerAccountId) return []
  const seen = new Set<string>()
  const items: SharedExpenseListItem[] = []
  for (const raw of rawExpenses) {
    const parsed = offlineSharedExpenseSchema.safeParse(raw)
    if (!parsed.success) continue
    const record = parsed.data
    const expense = record.expense
    if (!expense || seen.has(record.id)) continue
    const participants: SharedExpenseListItem['participants'] =
      record.participants.map((participant) => ({
        id: participant.id,
        accountId: participant.accountId ?? null,
        name: participant.name,
        image: participant.image ?? null,
        removed: participant.removed ?? false,
        pending: participant.pending ?? false,
        pendingFriendGroupId: null,
      }))
    const viewerParticipant = participants.find(
      (participant) =>
        participant.accountId === viewerAccountId && !participant.removed,
    )
    if (!viewerParticipant) continue
    const expenseDate = toValidDate(expense.expenseDate)
    if (!expenseDate) continue
    const createdAt = toValidDate(expense.createdAt ?? expense.expenseDate)
    if (!createdAt) continue

    const participantsById = new Map(
      participants.map((participant) => [participant.id, participant]),
    )
    const toShares = (
      shares: Array<{ ledgerParticipantId: string; shares: number }>,
    ) =>
      shares.map((share) => {
        const participant = participantsById.get(share.ledgerParticipantId)
        return {
          ledgerParticipant: {
            id: share.ledgerParticipantId,
            name: participant?.name ?? '',
            account:
              participant?.accountId != null
                ? {
                    id: participant.accountId,
                    name: participant.name,
                    image: participant.image,
                  }
                : null,
            removed: participant?.removed ?? false,
            pending: participant?.pending ?? false,
            pendingFriendGroupId: null,
          },
          shares: share.shares,
        }
      })

    const paidByList = toShares(expense.paidByList)
    const paidFor = toShares(expense.paidFor)
    const expenseId = record.expenseId ?? expense.id ?? record.id
    let yourShare: number | undefined
    if (expense.splitMode && expense.paidBySplitMode) {
      try {
        const balances = getBalances([
          {
            id: expenseId,
            amount: expense.amount,
            splitMode: expense.splitMode,
            paidBySplitMode: expense.paidBySplitMode,
            originalAmount: expense.originalAmount ?? null,
            originalCurrency: expense.originalCurrency ?? null,
            conversionRate: expense.conversionRate ?? null,
            conversionSource: expense.conversionSource ?? null,
            paidByList: expense.paidByList.map((share) => ({
              shares: share.shares,
              participant: { id: share.ledgerParticipantId },
            })),
            paidFor: expense.paidFor.map((share) => ({
              shares: share.shares,
              participant: { id: share.ledgerParticipantId },
            })),
            items: expense.items.map((item) => ({
              amount: item.amount,
              splitMode: item.splitMode,
              paidFor: item.paidFor.map((share) => ({
                participant: share.ledgerParticipantId,
                shares: share.shares,
              })),
            })),
            itemizedRemainder: expense.itemizedRemainder
              ? {
                  splitMode: expense.itemizedRemainder.splitMode,
                  allocationMode: expense.itemizedRemainder.allocationMode,
                  paidFor: expense.itemizedRemainder.paidFor.map((share) => ({
                    participant: share.ledgerParticipantId,
                    shares: share.shares,
                  })),
                }
              : null,
          },
        ])
        yourShare = balances[viewerParticipant.id]?.paidFor
      } catch {
        yourShare = undefined
      }
    }

    seen.add(record.id)
    items.push({
      id: record.id,
      expenseId,
      title: expense.title,
      amount: expense.amount,
      expenseDate,
      expenseTimeZone: expense.expenseTimeZone,
      createdAt,
      categoryId: expense.categoryId,
      currency: record.currency,
      currencyCode: record.currencyCode ?? null,
      originalAmount: expense.originalAmount ?? null,
      originalCurrency: expense.originalCurrency ?? null,
      conversionRate: expense.conversionRate ?? null,
      conversionSource: expense.conversionSource ?? null,
      paidByList,
      paidFor,
      participants,
      ...(yourShare !== undefined ? { yourShare } : {}),
    })
  }
  return items
}

export function searchOfflineSharedExpenses(
  expenses: readonly SharedExpenseListItem[],
  query: string,
): SharedExpenseListItem[] {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return [...expenses]
  return expenses.filter((expense) =>
    expense.title.toLocaleLowerCase().includes(needle),
  )
}

type TimelineSide = {
  ledgerParticipant: {
    id: string
    account?: { id: string } | null
    pending?: boolean
    pendingFriendGroupId?: string | null
  }
}

export type GroupTimelineExpense = {
  id: string
  expenseDate: Date | string
  expenseTimeZone: string
  createdAt: Date | string
  amount: number
  paidByList: TimelineSide[]
  paidFor: TimelineSide[]
}

export type FriendTimelineRow = {
  key: string
  kind: 'group' | 'shared'
  id: string
  expenseDate: Date | string
  expenseTimeZone: string
  createdAt: Date | string
  amount: number
  paidByList: TimelineSide[]
  paidFor: TimelineSide[]
  groupExpense?: GroupTimelineExpense
  sharedExpense?: SharedExpenseListItem
}

function groupRowFromExpense(expense: GroupTimelineExpense): FriendTimelineRow {
  return {
    key: `group:${expense.id}`,
    kind: 'group',
    id: expense.id,
    expenseDate: expense.expenseDate,
    expenseTimeZone: expense.expenseTimeZone,
    createdAt: expense.createdAt,
    amount: expense.amount,
    paidByList: expense.paidByList,
    paidFor: expense.paidFor,
    groupExpense: expense,
  }
}

function sharedRowFromExpense(
  expense: SharedExpenseListItem,
): FriendTimelineRow {
  return {
    key: `shared:${expense.id}`,
    kind: 'shared',
    id: expense.id,
    expenseDate: expense.expenseDate,
    expenseTimeZone: expense.expenseTimeZone,
    createdAt: expense.createdAt,
    amount: expense.amount,
    paidByList: expense.paidByList,
    paidFor: expense.paidFor,
    sharedExpense: expense,
  }
}

export function mergeFriendTimeline(args: {
  groupExpenses: ReadonlyArray<GroupTimelineExpense>
  sharedExpenses: ReadonlyArray<SharedExpenseListItem>
  sharedLastLoadedRow?: SortableTimelineKey | null
  groupHasMore: boolean
  sharedHasMore: boolean
  sortBy: SharedExpenseSortBy
  sortDir: SharedExpenseSortDir
}): {
  rows: FriendTimelineRow[]
  hasMore: boolean
  heldBack: boolean
} {
  const {
    groupExpenses,
    sharedExpenses,
    sharedLastLoadedRow,
    groupHasMore,
    sharedHasMore,
    sortBy,
    sortDir,
  } = args
  const comparator = (a: SortableTimelineKey, b: SortableTimelineKey) =>
    compareSharedTimelineKeys(a, b, sortBy, sortDir)

  const groupRows = groupExpenses.map(groupRowFromExpense).sort(comparator)
  const groupIds = new Set(groupExpenses.map((expense) => expense.id))
  const seenSharedIds = new Set<string>()
  const sharedRows = sharedExpenses
    .filter((expense) => {
      if (seenSharedIds.has(expense.id)) return false
      seenSharedIds.add(expense.id)
      if (groupIds.has(expense.id)) return false
      if (expense.expenseId && groupIds.has(expense.expenseId)) return false
      return true
    })
    .map(sharedRowFromExpense)
    .sort(comparator)

  const allRows = [...groupRows, ...sharedRows].sort(comparator)
  const hasMore = groupHasMore || sharedHasMore

  if (!hasMore) {
    return { rows: allRows, hasMore: false, heldBack: false }
  }

  const boundaries: SortableTimelineKey[] = []
  let missingBoundary = false
  if (groupHasMore) {
    const lastGroup = groupRows.at(-1)
    if (lastGroup) boundaries.push(lastGroup)
    else missingBoundary = true
  }
  if (sharedHasMore) {
    const lastShared = sharedLastLoadedRow ?? sharedRows.at(-1) ?? null
    if (lastShared) boundaries.push(lastShared)
    else missingBoundary = true
  }
  if (missingBoundary) {
    return { rows: [], hasMore: true, heldBack: allRows.length > 0 }
  }
  const earliestBoundary = boundaries.reduce((earliest, boundary) =>
    comparator(boundary, earliest) < 0 ? boundary : earliest,
  )
  const rows = allRows.filter((row) => comparator(row, earliestBoundary) <= 0)
  return { rows, hasMore: true, heldBack: rows.length < allRows.length }
}

export type FriendLedgerSharedExpensesSource = {
  enabled: boolean
  expenses: SharedExpenseListItem[]
  lastLoadedRow: SharedExpenseListItem | null
  hasMore: boolean
  isLoading: boolean
  isFetching: boolean
  isError: boolean
  fetchNextPage: () => Promise<void>
  refetch: () => Promise<unknown>
}

const noopAsync = async () => {}

/**
 * Loads the shared expenses relevant to a friend ledger timeline. Online the
 * authorized `list` endpoint is scoped server-side by `friendGroupId`
 * (including pending friends) and mirrors the timeline sort. Offline the same
 * timeline reads the exact downloaded group snapshot through
 * `useOfflineSharedExpenses({ friendGroupId })`, so pending invitees are
 * included without ever matching financial rows by display name.
 */
export function useFriendLedgerSharedExpenses(args: {
  groupId: string
  viewerAccountId: string | null
  enabled: boolean
  searchText: string
  sortBy: SharedExpenseSortBy
  sortDir: SharedExpenseSortDir
}): FriendLedgerSharedExpensesSource {
  const isOnline = useOnlineStatus()
  const enabled = args.enabled && isOnline
  const queryInput = useMemo(
    () => ({
      friendGroupId: args.groupId,
      limit: SHARED_EXPENSES_PAGE_SIZE,
      ...(args.searchText.trim() ? { query: args.searchText.trim() } : {}),
      sortBy: args.sortBy,
      sortDir: args.sortDir,
    }),
    [args.groupId, args.searchText, args.sortBy, args.sortDir],
  )
  const query = trpc.sharedExpenses.list.useInfiniteQuery(queryInput, {
    enabled,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
  })
  const liveAccessDenied = isSharedExpenseAccessDeniedError(query.error)
  const staleLivePlaceholder = query.isPlaceholderData === true
  const offline = useOfflineSharedExpenses({
    friendGroupId: args.groupId,
    enabled: args.enabled && !isOnline && !liveAccessDenied,
  })

  const liveExpenses = useMemo(() => {
    if (liveAccessDenied || staleLivePlaceholder) return []
    const pages = query.data?.pages
    if (!pages) return []
    const seen = new Set<string>()
    const rows: SharedExpenseListItem[] = []
    for (const page of pages) {
      for (const expense of page.sharedExpenses) {
        if (seen.has(expense.id)) continue
        seen.add(expense.id)
        rows.push(expense)
      }
    }
    return rows
  }, [liveAccessDenied, staleLivePlaceholder, query.data])

  const offlineExpenses = useMemo(() => {
    if (isOnline || !offline.data) return []
    const normalized = normalizeOfflineSharedExpenses(
      offline.data.sharedExpenses,
      args.viewerAccountId,
    )
    return searchOfflineSharedExpenses(normalized, args.searchText).sort(
      (a, b) => compareSharedTimelineKeys(a, b, args.sortBy, args.sortDir),
    )
  }, [
    isOnline,
    offline.data,
    args.viewerAccountId,
    args.searchText,
    args.sortBy,
    args.sortDir,
  ])

  const lastLoadedRow = useMemo(
    () =>
      liveAccessDenied || staleLivePlaceholder
        ? null
        : (query.data?.pages.at(-1)?.sharedExpenses.at(-1) ?? null),
    [liveAccessDenied, staleLivePlaceholder, query.data],
  )
  const hasMore =
    !liveAccessDenied && !staleLivePlaceholder && (query.hasNextPage ?? false)
  const fetchNextQueryPage = query.fetchNextPage
  const fetchNextPage = useCallback(async () => {
    if (
      liveAccessDenied ||
      staleLivePlaceholder ||
      !query.hasNextPage ||
      query.isFetchingNextPage
    )
      return
    await fetchNextQueryPage()
  }, [
    liveAccessDenied,
    staleLivePlaceholder,
    query.hasNextPage,
    query.isFetchingNextPage,
    fetchNextQueryPage,
  ])

  if (!isOnline) {
    const offlineAvailable =
      args.enabled && !liveAccessDenied && offline.data !== undefined
    return {
      enabled: args.enabled && !liveAccessDenied,
      expenses: offlineAvailable ? offlineExpenses : [],
      lastLoadedRow: null,
      hasMore: false,
      isLoading:
        args.enabled &&
        !liveAccessDenied &&
        !offlineAvailable &&
        offline.meta.availability === 'loading',
      isFetching: false,
      isError: false,
      fetchNextPage: noopAsync,
      refetch: noopAsync,
    }
  }

  return {
    enabled: enabled && !liveAccessDenied && !staleLivePlaceholder,
    expenses: liveExpenses,
    lastLoadedRow,
    hasMore,
    isLoading:
      enabled && !liveAccessDenied && !staleLivePlaceholder && query.isLoading,
    isFetching:
      enabled && !liveAccessDenied && !staleLivePlaceholder && query.isFetching,
    isError: enabled && query.isError,
    fetchNextPage,
    refetch: query.refetch,
  }
}
