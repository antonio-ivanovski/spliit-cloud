import { beforeEach, describe, expect, it, vi } from 'vitest'

import { resetConnectivityForTests } from '@/lib/connectivity'
import type * as ReadHooksModule from '@/lib/offline/read-hooks'
import { render, screen, waitFor } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  sharedList: vi.fn(),
  useOfflineSharedExpenses: vi.fn(),
  useCurrentAccount: vi.fn(),
  useSearch: vi.fn(),
  navigate: vi.fn(),
  useInView: vi.fn(),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    sharedExpenses: {
      list: { useInfiniteQuery: mocks.sharedList },
    },
  },
}))

vi.mock('@/lib/offline/read-hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof ReadHooksModule>()
  return {
    useOfflineSharedExpenses: mocks.useOfflineSharedExpenses,
    isSharedExpenseAccessDeniedError: actual.isSharedExpenseAccessDeniedError,
  }
})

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
  getRouteApi: () => ({ useSearch: mocks.useSearch }),
  useNavigate: () => mocks.navigate,
  Link: ({
    to,
    params,
    children,
    ...props
  }: {
    to: string
    params?: { sharedExpenseId?: string }
    children: React.ReactNode
    [key: string]: unknown
  }) => (
    <a
      href={
        params?.sharedExpenseId
          ? `/shared-expenses/${params.sharedExpenseId}`
          : to
      }
      {...props}
    >
      {children}
    </a>
  ),
}))

import { AllSharedExpensesPage } from './all-shared-expenses'
import type { SharedExpenseListItem } from './shared-expense-list-card'

function row(
  overrides: Partial<SharedExpenseListItem> = {},
): SharedExpenseListItem {
  const date = new Date('2026-06-15T12:00:00.000Z')
  return {
    id: 'shared-1',
    expenseId: 'expense-1',
    title: 'Road trip fuel',
    amount: 3000,
    expenseDate: date,
    expenseTimeZone: 'UTC',
    createdAt: date,
    categoryId: 'transportation',
    currency: '$',
    currencyCode: 'USD',
    originalAmount: null,
    originalCurrency: null,
    conversionRate: null,
    conversionSource: null,
    paidByList: [],
    paidFor: [],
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
        id: 'sp-pending',
        accountId: null,
        name: 'Pending invite',
        image: null,
        removed: false,
        pending: true,
        pendingFriendGroupId: 'group-1',
      },
    ],
    yourShare: 1500,
    ...overrides,
  }
}

describe('AllSharedExpensesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: true,
    })
    resetConnectivityForTests()
    mocks.useSearch.mockReturnValue({})
    mocks.useInView.mockReturnValue({ ref: vi.fn(), inView: false })
    mocks.useCurrentAccount.mockReturnValue({ data: { id: 'me' } })
    mocks.useOfflineSharedExpenses.mockReturnValue({
      data: undefined,
      meta: { availability: 'missing' },
    })
    mocks.sharedList.mockReturnValue({
      data: {
        pages: [{ sharedExpenses: [row()], hasMore: false, nextCursor: null }],
      },
      isLoading: false,
      isFetching: false,
      hasNextPage: false,
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
    })
  })

  it('renders paginated shared expenses with detail links and currency metadata', () => {
    render(<AllSharedExpensesPage />)

    expect(mocks.sharedList).toHaveBeenCalledWith(
      { limit: 20 },
      expect.objectContaining({ enabled: true }),
    )
    expect(
      screen.getByText(
        'Every expense you split with friends, all in one place.',
      ),
    ).toBeInTheDocument()
    const link = screen.getByTestId('shared-expense-shared-1')
    expect(link).toHaveAttribute('href', '/shared-expenses/shared-1')
    expect(link).toHaveTextContent('Road trip fuel')
    expect(link).toHaveTextContent('$30.00')
    expect(link).toHaveTextContent('USD')
    expect(link).toHaveTextContent('Pending invite')
    expect(link).toHaveTextContent('Your share: $15.00')
  })

  it('syncs the debounced search into the URL and query', async () => {
    const { user } = render(<AllSharedExpensesPage />)

    await user.type(screen.getByRole('searchbox'), 'fuel')
    await waitFor(
      () => {
        expect(mocks.navigate).toHaveBeenCalledWith({
          to: '/shared-expenses',
          search: { q: 'fuel' },
          replace: true,
        })
      },
      { timeout: 1000 },
    )
    await waitFor(() => {
      expect(mocks.sharedList).toHaveBeenLastCalledWith(
        { limit: 20, query: 'fuel' },
        expect.anything(),
      )
    })
  })

  it('shows the empty state when there are no shared expenses', () => {
    mocks.sharedList.mockReturnValue({
      data: {
        pages: [{ sharedExpenses: [], hasMore: false, nextCursor: null }],
      },
      isLoading: false,
      isFetching: false,
      hasNextPage: false,
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
    })

    render(<AllSharedExpensesPage />)

    expect(screen.getByText('No shared expenses yet.')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Split one expense with friends and it will show up here.',
      ),
    ).toBeInTheDocument()
  })

  it('suppresses cached shared expenses after an authoritative denied refetch', () => {
    const refetch = vi.fn()
    const cachedFailure = {
      data: {
        pages: [{ sharedExpenses: [row()], hasMore: true, nextCursor: null }],
      },
      isLoading: false,
      isFetching: false,
      hasNextPage: true,
      fetchNextPage: vi.fn(),
      refetch,
    }
    mocks.sharedList.mockReturnValue(cachedFailure)

    const { rerender } = render(<AllSharedExpensesPage />)
    expect(screen.getByTestId('shared-expense-shared-1')).toBeInTheDocument()

    mocks.sharedList.mockReturnValue({
      ...cachedFailure,
      error: { data: { code: 'FORBIDDEN' } },
      isError: true,
    })
    rerender(<AllSharedExpensesPage />)

    expect(screen.queryByTestId('shared-expense-shared-1')).toBeNull()
    expect(
      screen.getByText("Couldn't load shared expenses."),
    ).toBeInTheDocument()
  })

  it('renders downloaded shared expenses offline, newest first, and searches locally', async () => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    })
    resetConnectivityForTests()
    const offlineRow = (args: {
      id: string
      title: string
      expenseDate: Date
      accountId?: string | null
      removed?: boolean
      pendingName?: string
    }) => {
      const participants = [
        {
          id: 'op-me',
          accountId: args.accountId === undefined ? 'me' : args.accountId,
          name: 'Alex',
          image: null,
          removed: args.removed ?? false,
          pending: false,
        },
        args.pendingName
          ? {
              id: 'op-pending',
              accountId: null,
              name: args.pendingName,
              image: null,
              removed: false,
              pending: true,
            }
          : {
              id: 'op-peer',
              accountId: 'peer',
              name: 'Sam',
              image: null,
              removed: false,
              pending: false,
            },
      ]
      return {
        id: args.id,
        expenseId: `expense-${args.id}`,
        currency: '$',
        currencyCode: 'USD',
        participants,
        expense: {
          id: `expense-${args.id}`,
          title: args.title,
          amount: 2000,
          expenseDate: args.expenseDate,
          expenseTimeZone: 'UTC',
          createdAt: args.expenseDate,
          categoryId: 'dining-out',
          splitMode: 'EVENLY',
          paidBySplitMode: 'BY_AMOUNT',
          paidByList: [
            {
              ledgerParticipantId:
                args.accountId === undefined || args.accountId === 'me'
                  ? 'op-me'
                  : 'op-peer',
              shares: 2000,
            },
          ],
          paidFor: participants.map((participant) => ({
            ledgerParticipantId: participant.id,
            shares: 1,
          })),
        },
      }
    }
    mocks.useOfflineSharedExpenses.mockReturnValue({
      data: {
        sharedExpenses: [
          offlineRow({
            id: 'offline-old',
            title: 'Offline taxi',
            expenseDate: new Date('2026-06-14T12:00:00.000Z'),
          }),
          offlineRow({
            id: 'offline-new',
            title: 'Offline coffee',
            expenseDate: new Date('2026-06-16T12:00:00.000Z'),
          }),
          offlineRow({
            id: 'offline-pending',
            title: 'Offline pending',
            pendingName: 'Pending friend',
            expenseDate: new Date('2026-06-15T12:00:00.000Z'),
          }),
          offlineRow({
            id: 'offline-not-mine',
            title: 'Not mine',
            expenseDate: new Date('2026-06-17T12:00:00.000Z'),
            accountId: 'someone-else',
          }),
          offlineRow({
            id: 'offline-removed-me',
            title: 'Removed me',
            expenseDate: new Date('2026-06-17T12:00:00.000Z'),
            removed: true,
          }),
        ],
      },
      meta: { availability: 'ready' },
    })

    const { user } = render(<AllSharedExpensesPage />)

    expect(mocks.sharedList).toHaveBeenCalledWith(
      { limit: 20 },
      expect.objectContaining({ enabled: false }),
    )
    expect(mocks.useOfflineSharedExpenses).toHaveBeenCalledWith({
      enabled: true,
    })
    const newer = screen.getByTestId('shared-expense-offline-new')
    const older = screen.getByTestId('shared-expense-offline-old')
    expect(
      newer.compareDocumentPosition(older) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(screen.queryByTestId('shared-expense-offline-not-mine')).toBeNull()
    expect(screen.queryByTestId('shared-expense-offline-removed-me')).toBeNull()
    expect(newer).toHaveTextContent('Offline coffee')
    expect(newer).toHaveTextContent('Your share: $10.00')
    const pending = screen.getByTestId('shared-expense-offline-pending')
    expect(pending).toHaveTextContent('Pending friend')
    expect(pending).toHaveTextContent('Your share: $10.00')

    await user.type(screen.getByRole('searchbox'), 'coffee')
    await waitFor(
      () => {
        expect(
          screen.queryByTestId('shared-expense-offline-old'),
        ).not.toBeInTheDocument()
      },
      { timeout: 1500 },
    )
    expect(screen.getByTestId('shared-expense-offline-new')).toBeInTheDocument()
  })
})
