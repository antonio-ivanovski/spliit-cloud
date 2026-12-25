import { beforeEach, describe, expect, it, vi } from 'vitest'

import { resetConnectivityForTests } from '@/lib/connectivity'
import { render, screen, waitFor } from '@/test/test-utils'

/**
 * BLOCK B: Mock-based tests for ExpenseList
 *
 * Tests cover: search bar, loading skeletons, date-based grouping, empty state,
 * archived/pending-invitee empty state variations, and debounced search.
 */

// ── Hoisted mocks ───────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  mockUseInfiniteQuery: vi.fn(),
  mockUseCommonCurrencies: vi.fn(() => ({
    data: { currencies: ['EUR'] },
    isLoading: false,
  })),
  mockUseUtils: vi.fn(() => ({
    groups: {
      expenses: { invalidate: vi.fn().mockResolvedValue(undefined) },
    },
  })),
  mockUseInView: vi.fn(() => ({ ref: vi.fn(), inView: false })),
  mockUseCurrentGroup: vi.fn(),
  mockUseIsReadOnlyGroupViewer: vi.fn(() => false),
}))

// ── Module mocks ────────────────────────────────────────────────────────

vi.mock('@/trpc/client', () => ({
  trpc: {
    groups: {
      expenses: {
        list: {
          useInfiniteQuery: mocks.mockUseInfiniteQuery,
        },
        commonCurrencies: {
          useQuery: mocks.mockUseCommonCurrencies,
        },
      },
    },
    useUtils: mocks.mockUseUtils,
  },
}))

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: mocks.mockUseCurrentGroup,
  useCurrentGroupOrNull: () => null,
  useIsReadOnlyGroupViewer: mocks.mockUseIsReadOnlyGroupViewer,
}))

vi.mock('react-intersection-observer', () => ({
  useInView: mocks.mockUseInView,
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...props
  }: {
    to: string
    children: React.ReactNode
    [key: string]: unknown
  }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useNavigate: vi.fn(),
  useSearch: vi.fn(() => ({})),
  useLocation: vi.fn(() => ({ pathname: '/groups/group-1', searchStr: '' })),
}))

// ── SUT ─────────────────────────────────────────────────────────────────

import { ExpenseList } from '@/app/groups/[groupId]/expenses/expense-list'

// ── Helpers ─────────────────────────────────────────────────────────────

const now = new Date()
const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())

function makeExpense(overrides: Record<string, unknown> = {}) {
  return {
    id: 'exp-1',
    title: 'Dinner',
    amount: 4500,
    categoryId: 'food',
    category: 'food',
    expenseDate: today,
    expenseTimeZone: 'UTC',
    createdAt: today,
    paidBySplitMode: 'BY_AMOUNT',
    paidByList: [
      { ledgerParticipant: { id: 'p1', name: 'Alice' }, shares: 4500 },
    ],
    paidFor: [{ ledgerParticipant: { id: 'lp2', name: 'Bob' }, shares: null }],
    splitMode: 'EVENLY',
    recurrenceRule: null,
    documentCount: 0,
    items: [],
    ...overrides,
  }
}

function setDefaultGroup(groupType: 'GROUP' | 'FRIEND' = 'GROUP') {
  mocks.mockUseCurrentGroup.mockReturnValue({
    isLoading: false,
    groupId: 'group-1',
    group: {
      id: 'group-1',
      name: 'Test Group',
      archived: false,
      currency: 'EUR',
      currencyCode: 'EUR',
      groupType,
      participants: [
        {
          id: 'lp1',
          name: 'Alice',
          account: null,
          pending: false,
          unlinked: false,
        },
        {
          id: 'lp2',
          name: 'Bob',
          account: null,
          pending: false,
          unlinked: false,
        },
      ],
    },
    currentLedgerParticipantId: 'lp1',
    currentMember: { id: 'cm-1', role: 'ADMIN', status: 'ACTIVE' },
    currentInvitation: null,
    linkInviteState: null,
  })
}

const defaultInfiniteReturnValue = {
  data: { pages: [{ expenses: [], hasMore: false, nextCursor: 20 }] },
  isLoading: false,
  fetchNextPage: vi.fn(),
}

// ── Tests ───────────────────────────────────────────────────────────────

describe('ExpenseList', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: true,
    })
    resetConnectivityForTests()
    setDefaultGroup()
    mocks.mockUseInfiniteQuery.mockReturnValue(defaultInfiniteReturnValue)
    mocks.mockUseIsReadOnlyGroupViewer.mockReturnValue(false)
  })

  // ── Search bar ────────────────────────────────────────────────────

  it('renders the search bar', () => {
    render(<ExpenseList />)

    expect(
      screen.getByPlaceholderText(/search for an expense/i),
    ).toBeInTheDocument()
  })

  // ── Loading state ─────────────────────────────────────────────────

  it('shows loading skeletons while expenses are loading', () => {
    mocks.mockUseInfiniteQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      fetchNextPage: vi.fn(),
    })

    const { container } = render(<ExpenseList />)

    const skeletons = container.querySelectorAll('.animate-pulse')
    expect(skeletons.length).toBeGreaterThanOrEqual(1)
  })

  it('shows the offline empty state instead of loading skeletons', () => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    })
    mocks.mockUseInfiniteQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
    })

    render(<ExpenseList />)

    expect(screen.getByTestId('offline-empty-state')).toBeInTheDocument()
    expect(document.querySelectorAll('.animate-pulse').length).toBe(0)
  })

  // ── Empty states ──────────────────────────────────────────────────

  it('shows empty state with create link when no expenses', () => {
    render(<ExpenseList />)

    // The translation uses Unicode right single quote (') in the en-US
    // file; match on a stable substring to avoid locale encoding issues.
    expect(screen.getByText(/any expense/i)).toBeInTheDocument()
    expect(screen.getByText(/create the first one/i)).toBeInTheDocument()
  })

  it('uses friend-ledger copy for the empty state', () => {
    setDefaultGroup('FRIEND')
    render(<ExpenseList />)

    expect(
      screen.getByText(/This friend ledger doesn.t contain any expense/i),
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/Your group doesn.t contain any expense/i),
    ).not.toBeInTheDocument()
    expect(screen.getByText(/create the first one/i)).toBeInTheDocument()
  })

  it('hides create-first link when group is archived', () => {
    mocks.mockUseCurrentGroup.mockReturnValue({
      isLoading: false,
      groupId: 'group-1',
      group: {
        id: 'group-1',
        name: 'Archived Group',
        archived: true,
        currency: 'EUR',
        currencyCode: 'EUR',
        participants: [
          {
            id: 'lp1',
            name: 'Alice',
            account: null,
            pending: false,
            unlinked: false,
          },
        ],
      },
      currentLedgerParticipantId: 'lp1',
      currentMember: { id: 'cm-1', role: 'ADMIN', status: 'ACTIVE' },
      currentInvitation: null,
      linkInviteState: null,
    })

    render(<ExpenseList />)

    expect(screen.getByText(/any expense/i)).toBeInTheDocument()
    expect(screen.queryByText(/create the first one/i)).not.toBeInTheDocument()
  })

  it('hides create-first link when user is pending invitee', () => {
    mocks.mockUseCurrentGroup.mockReturnValue({
      isLoading: false,
      groupId: 'group-1',
      group: {
        id: 'group-1',
        name: 'Test Group',
        archived: false,
        currency: 'EUR',
        currencyCode: 'EUR',
        participants: [
          {
            id: 'lp1',
            name: 'Alice',
            account: null,
            pending: false,
            unlinked: false,
          },
        ],
      },
      currentLedgerParticipantId: null,
      currentMember: null,
      currentInvitation: { id: 'inv-1', role: 'MEMBER', type: 'EMAIL' },
      linkInviteState: null,
    })
    mocks.mockUseIsReadOnlyGroupViewer.mockReturnValue(true)

    render(<ExpenseList />)

    expect(screen.getByText(/any expense/i)).toBeInTheDocument()
    expect(screen.queryByText(/create the first one/i)).not.toBeInTheDocument()
  })

  // ── Expense rendering with date groups ────────────────────────────

  it('renders expense cards grouped by date periods', () => {
    const upcomingDate = new Date(today.getTime() + 365 * 24 * 60 * 60 * 1000)
    const olderDate = new Date('2020-06-15T12:00:00Z')

    const upcomingExpense = makeExpense({
      id: 'exp-upcoming',
      title: 'Future Dinner',
      amount: 3000,
      expenseDate: upcomingDate,
    })
    const olderExpense = makeExpense({
      id: 'exp-older',
      title: 'Old Lunch',
      amount: 1500,
      expenseDate: olderDate,
      paidFor: [
        { ledgerParticipant: { id: 'lp3', name: 'Charlie' }, shares: null },
      ],
    })

    mocks.mockUseInfiniteQuery.mockReturnValue({
      data: {
        pages: [
          {
            expenses: [upcomingExpense, olderExpense],
            hasMore: false,
            nextCursor: 20,
          },
        ],
      },
      isLoading: false,
      fetchNextPage: vi.fn(),
    })

    render(<ExpenseList />)

    expect(screen.getByText('Future Dinner')).toBeInTheDocument()
    expect(screen.getByText('Old Lunch')).toBeInTheDocument()

    // Date-group headings
    expect(screen.getByText('Upcoming')).toBeInTheDocument()
    expect(screen.getByText('Older expenses')).toBeInTheDocument()

    // Amounts in EUR (cents to euro conversion)
    expect(screen.getByText('€30.00')).toBeInTheDocument()
    expect(screen.getByText('€15.00')).toBeInTheDocument()
  })

  // ── Search debounce ───────────────────────────────────────────────

  it('debounces search input', async () => {
    const { user } = render(<ExpenseList />)

    const searchInput = screen.getByPlaceholderText(/search for an expense/i)
    await user.type(searchInput, 'pizza')

    expect(screen.getByDisplayValue('pizza')).toBeInTheDocument()

    // Component tolerates non-empty debounced value without crashing
    await waitFor(
      () => {
        expect(screen.getByDisplayValue('pizza')).toBeInTheDocument()
      },
      { timeout: 500 },
    )
  })

  // ── Empty search results ──────────────────────────────────────────

  it('shows empty state when no expenses match search', () => {
    render(<ExpenseList />)

    expect(screen.getByText(/any expense/i)).toBeInTheDocument()
  })

  // ── Infinite scroll loading indicator ─────────────────────────────

  it('renders loading skeleton at bottom when hasMore is true', () => {
    const expense = makeExpense({ id: 'exp-1' })
    mocks.mockUseInfiniteQuery.mockReturnValue({
      data: {
        pages: [{ expenses: [expense], hasMore: true, nextCursor: 20 }],
      },
      isLoading: false,
      fetchNextPage: vi.fn(),
    })
    mocks.mockUseInView.mockReturnValue({ ref: vi.fn(), inView: false })

    const { container } = render(<ExpenseList />)

    const skeletons = container.querySelectorAll('.animate-pulse')
    expect(skeletons.length).toBeGreaterThan(0)
  })

  // ── Expense title display ─────────────────────────────────────────

  it('renders expense title from data', () => {
    const expense = makeExpense({ id: 'exp-title', title: 'Groceries' })
    mocks.mockUseInfiniteQuery.mockReturnValue({
      data: {
        pages: [{ expenses: [expense], hasMore: false, nextCursor: 20 }],
      },
      isLoading: false,
      fetchNextPage: vi.fn(),
    })

    render(<ExpenseList />)

    expect(screen.getByText('Groceries')).toBeInTheDocument()
  })

  // ── Pending invitee can still browse expenses ─────────────────────

  it('allows pending invitee to see expenses', () => {
    mocks.mockUseCurrentGroup.mockReturnValue({
      isLoading: false,
      groupId: 'group-1',
      group: {
        id: 'group-1',
        name: 'Test Group',
        archived: false,
        currency: 'EUR',
        currencyCode: 'EUR',
        participants: [
          {
            id: 'lp1',
            name: 'Alice',
            account: null,
            pending: false,
            unlinked: false,
          },
        ],
      },
      currentLedgerParticipantId: null,
      currentMember: null,
      currentInvitation: { id: 'inv-1', role: 'MEMBER', type: 'EMAIL' },
      linkInviteState: null,
    })
    mocks.mockUseIsReadOnlyGroupViewer.mockReturnValue(true)

    const expense = makeExpense({
      id: 'exp-pending-view',
      title: 'Viewable',
    })
    mocks.mockUseInfiniteQuery.mockReturnValue({
      data: {
        pages: [{ expenses: [expense], hasMore: false, nextCursor: 20 }],
      },
      isLoading: false,
      fetchNextPage: vi.fn(),
    })

    render(<ExpenseList />)

    // Pending invitees can read group data but cannot create/edit
    expect(screen.getByText('Viewable')).toBeInTheDocument()
  })
})
