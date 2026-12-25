import { beforeEach, describe, expect, it, vi } from 'vitest'

import { resetConnectivityForTests } from '@/lib/connectivity'
import type * as ReadHooksModule from '@/lib/offline/read-hooks'
import { render, screen, waitFor } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  useOfflineExpenses: vi.fn(),
  useOfflineSharedExpenses: vi.fn(),
  sharedList: vi.fn(),
  useCurrentGroup: vi.fn(),
  useCurrentGroupOrNull: vi.fn(),
  useCurrentAccount: vi.fn(),
  useInView: vi.fn(),
  useSearch: vi.fn(),
}))

vi.mock('@/lib/offline/read-hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof ReadHooksModule>()
  return {
    useOfflineExpenses: mocks.useOfflineExpenses,
    useOfflineSharedExpenses: mocks.useOfflineSharedExpenses,
    isSharedExpenseAccessDeniedError: actual.isSharedExpenseAccessDeniedError,
  }
})

vi.mock('@/trpc/client', () => ({
  trpc: {
    groups: {
      expenses: {
        list: { useInfiniteQuery: vi.fn() },
        commonCurrencies: {
          useQuery: () => ({ data: { currencies: [] }, isLoading: false }),
        },
      },
    },
    sharedExpenses: {
      list: { useInfiniteQuery: mocks.sharedList },
    },
    useUtils: () => ({}),
  },
}))

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: mocks.useCurrentGroup,
  useCurrentGroupOrNull: mocks.useCurrentGroupOrNull,
  useIsReadOnlyGroupViewer: () => false,
}))

vi.mock('@/lib/use-current-account', () => ({
  useCurrentAccount: mocks.useCurrentAccount,
}))

vi.mock('@/components/account-preferences-sync', () => ({
  useSyncedAccountPreferences: () => ({ timeZone: 'UTC' }),
}))

vi.mock('react-intersection-observer', () => ({
  useInView: mocks.useInView,
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...props
  }: {
    to: string
    params?: {
      sharedExpenseId?: string
      groupId?: string
      expenseId?: string
    }
    children: React.ReactNode
    [key: string]: unknown
  }) => {
    const href = params?.sharedExpenseId
      ? `/shared-expenses/${params.sharedExpenseId}`
      : params?.groupId && params?.expenseId
        ? `/groups/${params.groupId}/expenses/${params.expenseId}`
        : to
    return (
      <a href={href} {...props}>
        {children}
      </a>
    )
  },
  useNavigate: vi.fn(),
  useSearch: mocks.useSearch,
  useLocation: vi.fn(() => ({ pathname: '/groups/group-1', searchStr: '' })),
}))

import { ExpenseList } from '@/app/groups/[groupId]/expenses/expense-list'

import {
  compareSharedTimelineKeys,
  filterSharedExpenses,
  mergeFriendTimeline,
  normalizeOfflineSharedExpenses,
  searchOfflineSharedExpenses,
  type SharedExpenseFilters,
} from './friend-ledger-shared-expenses'
import {
  SharedExpenseListCard,
  type SharedExpenseListItem,
} from './shared-expense-list-card'

const now = new Date()
const today = new Date(
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12),
)

function groupParticipant(id: string, accountId: string, name: string) {
  return {
    id,
    name,
    account: { id: accountId, name, image: null },
    pending: false,
    unlinked: false,
  }
}

function friendGroupContext(options?: {
  groupId?: string
  members?: Array<Record<string, unknown>>
  invitations?: Array<Record<string, unknown>>
  participants?: Array<Record<string, unknown>>
}) {
  const groupId = options?.groupId ?? 'group-1'
  const ledgerId = `ledger-${groupId}`
  const context = {
    isLoading: false as const,
    groupId,
    group: {
      id: groupId,
      name: '',
      archived: false,
      scheduledDeletionAt: null,
      createdAt: today,
      groupType: 'FRIEND',
      emoji: null,
      color: null,
      ledgerId,
      friendPairKey: 'me:peer',
      ledger: {
        id: ledgerId,
        currency: '$',
        currencyCode: 'USD',
        createdAt: today,
      },
      currency: '$',
      currencyCode: 'USD',
      defaultEntryCurrencyCode: null,
      defaultSettlementView: 'SIMPLIFIED',
      members: options?.members ?? [
        {
          id: 'gm-me',
          accountId: 'me',
          status: 'ACTIVE',
          account: { id: 'me', name: 'Alex', image: null },
          ledgerParticipant: { id: 'lp-me' },
        },
        {
          id: 'gm-peer',
          accountId: 'peer',
          status: 'ACTIVE',
          account: { id: 'peer', name: 'Sam', image: null },
          ledgerParticipant: { id: 'lp-peer' },
        },
      ],
      invitations: options?.invitations ?? [],
      participants: options?.participants ?? [
        groupParticipant('lp-me', 'me', 'Alex'),
        groupParticipant('lp-peer', 'peer', 'Sam'),
      ],
    },
    displayName: 'Sam',
    currentLedgerParticipantId: 'lp-me',
    currentMember: { id: 'gm-me', role: 'ADMIN', status: 'ACTIVE' },
    currentInvitation: null,
    linkInviteState: null,
  }
  mocks.useCurrentGroup.mockReturnValue(context)
  mocks.useCurrentGroupOrNull.mockReturnValue(context)
}

function groupExpense(overrides: Record<string, unknown> = {}) {
  return {
    id: 'group-expense',
    title: 'Group expense',
    amount: 1000,
    categoryId: 'dining-out',
    category: 'food',
    expenseDate: today,
    expenseTimeZone: 'UTC',
    createdAt: today,
    paidBySplitMode: 'BY_AMOUNT',
    paidByList: [
      {
        ledgerParticipant: {
          id: 'lp-me',
          name: 'Alex',
          account: { id: 'me', name: 'Alex', image: null },
          removed: false,
        },
        shares: 1000,
      },
    ],
    paidFor: [
      {
        ledgerParticipant: {
          id: 'lp-peer',
          name: 'Sam',
          account: { id: 'peer', name: 'Sam', image: null },
          removed: false,
        },
        shares: 1,
      },
    ],
    splitMode: 'EVENLY',
    recurrenceRule: null,
    documentCount: 0,
    items: [],
    ...overrides,
  }
}

function sharedRow(
  overrides: Partial<SharedExpenseListItem> = {},
): SharedExpenseListItem {
  return {
    id: 'shared-1',
    expenseId: 'canonical-shared-1',
    title: 'Shared lunch',
    amount: 3000,
    expenseDate: new Date(today.getTime() - 2 * 60 * 60 * 1000),
    expenseTimeZone: 'UTC',
    createdAt: new Date(today.getTime() - 2 * 60 * 60 * 1000),
    categoryId: 'dining-out',
    currency: '$',
    currencyCode: 'USD',
    originalAmount: null,
    originalCurrency: null,
    conversionRate: null,
    conversionSource: null,
    paidByList: [
      {
        ledgerParticipant: {
          id: 'sp-me',
          name: 'Alex',
          account: { id: 'me', name: 'Alex', image: null },
          removed: false,
          pending: false,
          pendingFriendGroupId: null,
        },
        shares: 3000,
      },
    ],
    paidFor: [
      {
        ledgerParticipant: {
          id: 'sp-me',
          name: 'Alex',
          account: { id: 'me', name: 'Alex', image: null },
          removed: false,
          pending: false,
          pendingFriendGroupId: null,
        },
        shares: 1,
      },
      {
        ledgerParticipant: {
          id: 'sp-peer',
          name: 'Sam',
          account: { id: 'peer', name: 'Sam', image: null },
          removed: false,
          pending: false,
          pendingFriendGroupId: null,
        },
        shares: 1,
      },
    ],
    participants: [
      {
        id: 'sp-me',
        accountId: 'me',
        name: 'Alex',
        image: null,
        removed: false,
        pending: false,
        pendingFriendGroupId: null,
      },
      {
        id: 'sp-peer',
        accountId: 'peer',
        name: 'Sam',
        image: null,
        removed: false,
        pending: false,
        pendingFriendGroupId: null,
      },
    ],
    yourShare: 1500,
    ...overrides,
  }
}

function readyGroupExpenses(
  expenses: unknown[],
  overrides: Record<string, unknown> = {},
) {
  return {
    data: { pages: [{ expenses, hasMore: false, nextOffset: null }] },
    meta: { availability: 'ready', source: 'network', refreshing: false },
    hasMore: false,
    isLoading: false,
    fetchNextPage: vi.fn().mockResolvedValue(undefined),
    refetch: vi.fn(),
    ...overrides,
  }
}

function offlineSharedExpense(args: {
  id: string
  title?: string
  amount?: number
  expenseDate?: Date
  createdAt?: Date
  participants?: Array<{
    id: string
    accountId: string | null
    name: string
    pending?: boolean
    removed?: boolean
  }>
  paidByList?: Array<{ ledgerParticipantId: string; shares: number }>
  paidFor?: Array<{ ledgerParticipantId: string; shares: number }>
}) {
  const amount = args.amount ?? 1200
  const expenseDate = args.expenseDate ?? new Date('2026-06-15T12:00:00.000Z')
  const participants = args.participants ?? [
    { id: 'op-me', accountId: 'me', name: 'Alex' },
    { id: 'op-peer', accountId: 'peer', name: 'Sam' },
  ]
  const firstParticipant = participants[0]!
  return {
    id: args.id,
    expenseId: `expense-${args.id}`,
    currency: '$',
    currencyCode: 'USD',
    participants: participants.map((participant) => ({
      image: null,
      removed: false,
      pending: false,
      ...participant,
    })),
    expense: {
      id: `expense-${args.id}`,
      title: args.title ?? 'Offline shared',
      amount,
      expenseDate,
      expenseTimeZone: 'UTC',
      createdAt: args.createdAt ?? expenseDate,
      categoryId: 'dining-out',
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: args.paidByList ?? [
        { ledgerParticipantId: firstParticipant.id, shares: amount },
      ],
      paidFor:
        args.paidFor ??
        participants.map((participant) => ({
          ledgerParticipantId: participant.id,
          shares: 1,
        })),
    },
  }
}

function readySharedExpenses(
  sharedExpenses: unknown[],
  overrides: Record<string, unknown> = {},
) {
  return {
    data: {
      pages: [{ sharedExpenses, hasMore: false, nextCursor: null }],
    },
    isLoading: false,
    isFetching: false,
    hasNextPage: false,
    fetchNextPage: vi.fn().mockResolvedValue(undefined),
    refetch: vi.fn(),
    ...overrides,
  }
}

describe('friend ledger unified shared-expense timeline', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: true,
    })
    resetConnectivityForTests()
    mocks.useSearch.mockReturnValue({})
    mocks.useCurrentAccount.mockReturnValue({ data: { id: 'me' } })
    mocks.useInView.mockReturnValue({ ref: vi.fn(), inView: false })
    mocks.useOfflineExpenses.mockReturnValue(readyGroupExpenses([]))
    mocks.useOfflineSharedExpenses.mockReturnValue({
      data: undefined,
      meta: {},
    })
    mocks.sharedList.mockReturnValue(readySharedExpenses([]))
    friendGroupContext()
  })

  it('merges shared expenses chronologically into the friend ledger timeline and links to shared detail', () => {
    const earlier = new Date(today.getTime() - 4 * 60 * 60 * 1000)
    const sharedDate = new Date(today.getTime() - 2 * 60 * 60 * 1000)
    mocks.useOfflineExpenses.mockReturnValue(
      readyGroupExpenses([
        groupExpense({
          id: 'group-new',
          title: 'Group newer',
          expenseDate: today,
        }),
        groupExpense({
          id: 'group-old',
          title: 'Group older',
          expenseDate: earlier,
        }),
      ]),
    )
    mocks.sharedList.mockReturnValue(
      readySharedExpenses([
        sharedRow({ expenseDate: sharedDate, createdAt: sharedDate }),
      ]),
    )

    const { container } = render(<ExpenseList />)

    expect(mocks.sharedList).toHaveBeenCalledWith(
      {
        friendGroupId: 'group-1',
        limit: 20,
        sortBy: 'expenseDate',
        sortDir: 'desc',
      },
      expect.objectContaining({ enabled: true }),
    )
    const rows = Array.from(
      container.querySelectorAll(
        '[data-testid^="expense-item-"], [data-testid^="friend-shared-expense-"]',
      ),
    ).map((row) => row.getAttribute('data-testid'))
    expect(rows).toEqual([
      'expense-item-group-new',
      'friend-shared-expense-shared-1',
      'expense-item-group-old',
    ])
    const card = screen.getByTestId('friend-shared-expense-shared-1')
    expect(card).toHaveAttribute('href', '/shared-expenses/shared-1')
    expect(card).toHaveTextContent('Shared lunch')
    expect(card).toHaveTextContent('$30.00')
    expect(card).toHaveTextContent('Your share: $15.00')
    expect(card).toHaveTextContent('Split with Alex, Sam')
    expect(card).toHaveTextContent('USD')
    expect(screen.queryByText('Shared expenses')).not.toBeInTheDocument()
  })

  it('clears previous friend shared rows on ledger switch and authoritative denial', () => {
    friendGroupContext({ groupId: 'group-a' })
    mocks.sharedList.mockReturnValue(
      readySharedExpenses([sharedRow({ id: 'shared-a', title: 'Shared A' })]),
    )

    const { rerender } = render(<ExpenseList />)
    expect(
      screen.getByTestId('friend-shared-expense-shared-a'),
    ).toBeInTheDocument()

    friendGroupContext({ groupId: 'group-b' })
    mocks.sharedList.mockReturnValue(
      readySharedExpenses([sharedRow({ id: 'shared-a', title: 'Shared A' })], {
        isPlaceholderData: true,
        isFetching: true,
      }),
    )
    rerender(<ExpenseList />)
    expect(mocks.sharedList).toHaveBeenLastCalledWith(
      expect.objectContaining({ friendGroupId: 'group-b' }),
      expect.objectContaining({ enabled: true }),
    )
    expect(
      screen.queryByTestId('friend-shared-expense-shared-a'),
    ).not.toBeInTheDocument()

    mocks.sharedList.mockReturnValue(
      readySharedExpenses([sharedRow({ id: 'shared-b', title: 'Shared B' })], {
        error: { data: { code: 'FORBIDDEN' } },
        isError: true,
      }),
    )
    rerender(<ExpenseList />)
    expect(
      screen.queryByTestId('friend-shared-expense-shared-b'),
    ).not.toBeInTheDocument()
  })

  it('applies active group filters to shared expenses', () => {
    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10)
    mocks.useSearch.mockReturnValue({
      expCategories: 'dining-out',
      expPaidFor: 'lp-peer',
      expDateFrom: yesterday,
      expShowAll: 'true',
    })
    mocks.useOfflineExpenses.mockReturnValue(
      readyGroupExpenses([groupExpense({ id: 'group-new' })]),
    )
    const matching = sharedRow()
    const nonMatching = sharedRow({
      id: 'shared-2',
      title: 'Shared taxi',
      categoryId: 'transportation',
    })
    mocks.sharedList.mockReturnValue(
      readySharedExpenses([matching, nonMatching]),
    )

    render(<ExpenseList />)

    expect(
      screen.getByTestId('friend-shared-expense-shared-1'),
    ).toBeInTheDocument()
    expect(
      screen.queryByTestId('friend-shared-expense-shared-2'),
    ).not.toBeInTheDocument()
  })

  it('requests the next page from both the ledger and shared timelines', async () => {
    mocks.useInView.mockReturnValue({ ref: vi.fn(), inView: true })
    const fetchGroupNext = vi.fn().mockResolvedValue(undefined)
    const fetchSharedNext = vi.fn().mockResolvedValue(undefined)
    mocks.useOfflineExpenses.mockReturnValue(
      readyGroupExpenses([groupExpense({ id: 'group-new' })], {
        hasMore: true,
        fetchNextPage: fetchGroupNext,
      }),
    )
    mocks.sharedList.mockReturnValue(
      readySharedExpenses([sharedRow()], {
        hasNextPage: true,
        fetchNextPage: fetchSharedNext,
      }),
    )

    render(<ExpenseList />)

    await waitFor(() => {
      expect(fetchGroupNext).toHaveBeenCalled()
      expect(fetchSharedNext).toHaveBeenCalled()
    })
  })

  it('shows downloaded shared expenses for a non-accepted friend, scoped by exact group id', () => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    })
    resetConnectivityForTests()
    friendGroupContext({
      members: [
        {
          id: 'gm-me',
          accountId: 'me',
          status: 'ACTIVE',
          account: { id: 'me', name: 'Alex', image: null },
          ledgerParticipant: { id: 'lp-me' },
        },
      ],
      invitations: [
        { id: 'invite-1', status: 'PENDING', temporaryName: 'Pending friend' },
      ],
      participants: [
        groupParticipant('lp-me', 'me', 'Alex'),
        {
          ...groupParticipant('lp-pending', 'pending', 'Pending friend'),
          account: null,
          accountId: null,
          pending: true,
        },
      ],
    })
    const pendingDate = new Date(today.getTime() - 2 * 60 * 60 * 1000)
    mocks.useOfflineExpenses.mockReturnValue(
      readyGroupExpenses([groupExpense({ id: 'group-new' })], {
        meta: { availability: 'ready', source: 'download', refreshing: false },
      }),
    )
    mocks.useOfflineSharedExpenses.mockReturnValue({
      data: {
        sharedExpenses: [
          offlineSharedExpense({
            id: 'offline-pending',
            title: 'Offline invite',
            expenseDate: pendingDate,
            createdAt: pendingDate,
            participants: [
              { id: 'op-me', accountId: 'me', name: 'Alex' },
              {
                id: 'op-pending',
                accountId: null,
                name: 'Pending friend',
                pending: true,
              },
            ],
          }),
          offlineSharedExpense({
            id: 'offline-unauthorized',
            title: 'Not yours',
            participants: [
              { id: 'op-peer', accountId: 'peer', name: 'Sam' },
              { id: 'op-other', accountId: 'other', name: 'Other' },
            ],
          }),
        ],
      },
      meta: { availability: 'ready' },
    })

    const { container } = render(<ExpenseList />)

    expect(mocks.sharedList).toHaveBeenCalledWith(
      expect.objectContaining({ friendGroupId: 'group-1' }),
      expect.objectContaining({ enabled: false }),
    )
    expect(mocks.useOfflineSharedExpenses).toHaveBeenCalledWith({
      friendGroupId: 'group-1',
      enabled: true,
    })
    const rows = Array.from(
      container.querySelectorAll(
        '[data-testid^="expense-item-"], [data-testid^="friend-shared-expense-"]',
      ),
    ).map((row) => row.getAttribute('data-testid'))
    expect(rows).toEqual([
      'expense-item-group-new',
      'friend-shared-expense-offline-pending',
    ])
    expect(
      screen.getByTestId('friend-shared-expense-offline-pending'),
    ).toHaveTextContent('Offline invite')
  })
})

describe('friend timeline merge pagination', () => {
  const sort = { sortBy: 'expenseDate' as const, sortDir: 'desc' as const }
  const base = new Date('2026-06-15T12:00:00.000Z')
  const hoursAgo = (hours: number) =>
    new Date(base.getTime() - hours * 60 * 60 * 1000)

  function shared(
    overrides: Partial<SharedExpenseListItem>,
  ): SharedExpenseListItem {
    return sharedRow({
      expenseDate: base,
      createdAt: base,
      ...overrides,
    })
  }

  it('holds back shared rows older than the last loaded ledger page until the ledger is exhausted', () => {
    const loaded = mergeFriendTimeline({
      groupExpenses: [
        {
          ...groupExpense({ id: 'g1' }),
          expenseDate: hoursAgo(1),
          createdAt: hoursAgo(1),
        },
        {
          ...groupExpense({ id: 'g2' }),
          expenseDate: hoursAgo(5),
          createdAt: hoursAgo(5),
        },
      ],
      sharedExpenses: [
        shared({
          id: 's-new',
          expenseDate: hoursAgo(0),
          createdAt: hoursAgo(0),
        }),
        shared({
          id: 's-old',
          expenseDate: hoursAgo(8),
          createdAt: hoursAgo(8),
        }),
      ],
      groupHasMore: true,
      sharedHasMore: false,
      ...sort,
    })

    expect(loaded.hasMore).toBe(true)
    expect(loaded.heldBack).toBe(true)
    expect(loaded.rows.map((row) => row.key)).toEqual([
      'shared:s-new',
      'group:g1',
      'group:g2',
    ])

    const exhausted = mergeFriendTimeline({
      groupExpenses: [
        {
          ...groupExpense({ id: 'g1' }),
          expenseDate: hoursAgo(1),
          createdAt: hoursAgo(1),
        },
        {
          ...groupExpense({ id: 'g2' }),
          expenseDate: hoursAgo(5),
          createdAt: hoursAgo(5),
        },
      ],
      sharedExpenses: [
        shared({
          id: 's-new',
          expenseDate: hoursAgo(0),
          createdAt: hoursAgo(0),
        }),
        shared({
          id: 's-old',
          expenseDate: hoursAgo(8),
          createdAt: hoursAgo(8),
        }),
      ],
      groupHasMore: false,
      sharedHasMore: false,
      ...sort,
    })

    expect(exhausted.hasMore).toBe(false)
    expect(exhausted.heldBack).toBe(false)
    expect(exhausted.rows.map((row) => row.key)).toEqual([
      'shared:s-new',
      'group:g1',
      'group:g2',
      'shared:s-old',
    ])
  })

  it('does not double-count a shared expense already present in the ledger list', () => {
    const merged = mergeFriendTimeline({
      groupExpenses: [
        {
          ...groupExpense({ id: 'canonical-shared-1' }),
          expenseDate: hoursAgo(2),
          createdAt: hoursAgo(2),
        },
      ],
      sharedExpenses: [
        shared({ id: 's-dup', expenseId: 'canonical-shared-1' }),
      ],
      groupHasMore: false,
      sharedHasMore: false,
      ...sort,
    })

    expect(merged.rows).toHaveLength(1)
    expect(merged.rows[0]?.kind).toBe('group')
  })
})

describe('offline shared expense normalization', () => {
  it('keeps only active-viewer records, computes your share and never leaks pending group ids', () => {
    const normalized = normalizeOfflineSharedExpenses(
      [
        offlineSharedExpense({ id: 'peer', title: 'Peer lunch' }),
        offlineSharedExpense({
          id: 'pending',
          title: 'Pending lunch',
          participants: [
            { id: 'op-me', accountId: 'me', name: 'Alex' },
            {
              id: 'op-pending',
              accountId: null,
              name: 'Pending friend',
              pending: true,
            },
          ],
        }),
        offlineSharedExpense({
          id: 'removed-viewer',
          participants: [
            {
              id: 'op-me',
              accountId: 'me',
              name: 'Alex',
              removed: true,
            },
            { id: 'op-peer', accountId: 'peer', name: 'Sam' },
          ],
        }),
        offlineSharedExpense({
          id: 'not-viewer',
          participants: [
            { id: 'op-peer', accountId: 'peer', name: 'Sam' },
            { id: 'op-other', accountId: 'other', name: 'Other' },
          ],
        }),
        { id: 'draft-only', participants: [], expense: null },
        offlineSharedExpense({ id: 'peer', title: 'Duplicate peer' }),
      ],
      'me',
    )

    expect(normalized.map((expense) => expense.id)).toEqual(['peer', 'pending'])
    expect(normalized[0]?.expenseId).toBe('expense-peer')
    expect(normalized[0]?.yourShare).toBe(600)
    expect(normalized[1]?.participants[1]).toMatchObject({
      accountId: null,
      name: 'Pending friend',
      pending: true,
      pendingFriendGroupId: null,
    })
    expect(
      normalized[1]?.paidFor.map(
        (share) => share.ledgerParticipant.pendingFriendGroupId,
      ),
    ).toEqual([null, null])
    expect(
      normalizeOfflineSharedExpenses([offlineSharedExpense({ id: 'x' })], null),
    ).toEqual([])
  })

  it('searches normalized offline shared expenses by title', () => {
    const normalized = normalizeOfflineSharedExpenses(
      [
        offlineSharedExpense({ id: 'peer', title: 'Peer lunch' }),
        offlineSharedExpense({
          id: 'pending',
          title: 'Pending coffee',
          participants: [
            { id: 'op-me', accountId: 'me', name: 'Alex' },
            {
              id: 'op-pending',
              accountId: null,
              name: 'Pending friend',
              pending: true,
            },
          ],
        }),
      ],
      'me',
    )

    expect(
      searchOfflineSharedExpenses(normalized, 'COFFEE').map(
        (expense) => expense.id,
      ),
    ).toEqual(['pending'])
    expect(
      searchOfflineSharedExpenses(normalized, '  ').map(
        (expense) => expense.id,
      ),
    ).toEqual(['peer', 'pending'])
  })
})

describe('shared timeline comparator tie-breaks', () => {
  const expenseDate = new Date('2026-06-15T12:00:00.000Z')
  const createdAt = new Date('2026-06-15T12:00:00.000Z')
  const row = (
    id: string,
    overrides: Partial<{
      expenseDate: Date
      createdAt: Date
      amount: number
    }> = {},
  ) => ({ id, expenseDate, createdAt, amount: 100, ...overrides })

  it('uses createdAt desc then id desc for equal expense dates regardless of direction', () => {
    const newer = row('a', {
      createdAt: new Date(createdAt.getTime() + 1000),
    })
    expect(
      compareSharedTimelineKeys(newer, row('b'), 'expenseDate', 'desc'),
    ).toBeLessThan(0)
    expect(
      compareSharedTimelineKeys(newer, row('b'), 'expenseDate', 'asc'),
    ).toBeLessThan(0)
    expect(
      compareSharedTimelineKeys(row('a'), row('b'), 'expenseDate', 'desc'),
    ).toBeGreaterThan(0)
  })

  it('uses id desc for equal createdAt and amount sort keys', () => {
    expect(
      compareSharedTimelineKeys(
        row('a', { createdAt }),
        row('b', { createdAt }),
        'createdAt',
        'asc',
      ),
    ).toBeGreaterThan(0)
    expect(
      compareSharedTimelineKeys(row('a'), row('b'), 'amount', 'desc'),
    ).toBeGreaterThan(0)
    expect(
      compareSharedTimelineKeys(row('a'), row('b'), 'amount', 'asc'),
    ).toBeGreaterThan(0)
  })
})

describe('shared expense filtering', () => {
  const baseFilters: SharedExpenseFilters = {
    hideSettlements: true,
    categories: [],
    paidBy: [],
    paidByMatch: 'any',
    paidFor: [],
    paidForMatch: 'any',
    currencies: [],
  }
  const group = {
    id: 'group-1',
    participants: [
      groupParticipant('lp-me', 'me', 'Alex'),
      groupParticipant('lp-peer', 'peer', 'Sam'),
    ],
  }

  it('matches participant filters by account identity and pending friend group', () => {
    const active = sharedRow({ id: 'active' })
    const pending = sharedRow({
      id: 'pending',
      participants: [
        active.participants[0]!,
        {
          id: 'sp-pending',
          accountId: null,
          name: 'Pending invite',
          image: null,
          removed: false,
          pending: true,
          pendingFriendGroupId: 'group-1',
        },
      ],
      paidFor: [
        {
          ledgerParticipant: {
            id: 'sp-pending',
            name: 'Pending invite',
            account: null,
            removed: false,
            pending: true,
            pendingFriendGroupId: 'group-1',
          },
          shares: 1,
        },
      ],
    })

    expect(
      filterSharedExpenses({
        expenses: [active, pending],
        filters: { ...baseFilters, paidFor: ['lp-peer'], paidForMatch: 'any' },
        group,
      }).map((row) => row.id),
    ).toEqual(['active'])

    expect(
      filterSharedExpenses({
        expenses: [active, pending],
        filters: {
          ...baseFilters,
          paidFor: ['lp-pending'],
          paidForMatch: 'exact',
        },
        group: {
          id: 'group-1',
          participants: [
            groupParticipant('lp-me', 'me', 'Alex'),
            {
              id: 'lp-pending',
              name: 'Pending invite',
              account: null,
              pending: true,
            },
          ],
        },
      }).map((row) => row.id),
    ).toEqual(['pending'])
  })

  it('filters by currency, amount and date like the ledger list', () => {
    const matching = sharedRow({
      id: 'matching',
      originalCurrency: 'EUR',
      amount: 2500,
      expenseDate: new Date('2026-06-10T12:00:00.000Z'),
    })
    const otherCurrency = sharedRow({
      id: 'other-currency',
      originalCurrency: 'GBP',
      amount: 2500,
      expenseDate: new Date('2026-06-10T12:00:00.000Z'),
    })
    const tooOld = sharedRow({
      id: 'too-old',
      originalCurrency: 'EUR',
      amount: 2500,
      expenseDate: new Date('2026-05-01T12:00:00.000Z'),
    })

    expect(
      filterSharedExpenses({
        expenses: [matching, otherCurrency, tooOld],
        filters: {
          ...baseFilters,
          currencies: ['EUR'],
          minAmount: 2000,
          maxAmount: 3000,
          dateFrom: new Date('2026-06-01T00:00:00.000Z'),
        },
        group,
      }).map((row) => row.id),
    ).toEqual(['matching'])
  })
})

describe('SharedExpenseListCard pending state', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: true,
    })
  })

  it('shows pending participants and their shared detail link', () => {
    const row = sharedRow({
      participants: [
        sharedRow().participants[0]!,
        {
          id: 'sp-pending',
          accountId: null,
          name: 'Pending invite',
          image: null,
          removed: false,
          pending: true,
          pendingFriendGroupId: 'group-1',
        },
      ],
    })
    render(<SharedExpenseListCard expense={row} accountTimeZone="UTC" />)

    const link = screen.getByTestId('shared-expense-shared-1')
    expect(link).toHaveAttribute('href', '/shared-expenses/shared-1')
    expect(link).toHaveTextContent('Pending invite')
    expect(link).toHaveTextContent('USD')
  })
})
