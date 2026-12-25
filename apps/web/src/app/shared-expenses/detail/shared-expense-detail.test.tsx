import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as OfflineReadHooks from '@/lib/offline/read-hooks'
import { render, screen } from '@/test/test-utils'

import type { SharedExpenseFxSnapshot } from '../fx/types'

const mocks = vi.hoisted(() => ({
  getQuery: vi.fn(),
  deleteMutation: vi.fn(),
  online: vi.fn(() => true),
  offlineWithoutData: vi.fn(() => false),
  serverUnreachableWithoutData: vi.fn(() => false),
  useOfflineSharedExpense: vi.fn(),
  refetch: vi.fn(),
  recurrenceGet: vi.fn(),
  settlementAwarenessQuery: vi.fn(),
  participantsGet: vi.fn(),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      invalidate: vi.fn(),
      sharedExpenses: {
        get: { invalidate: vi.fn() },
        list: { invalidate: vi.fn() },
        listForFriend: { invalidate: vi.fn() },
        friends: { invalidate: vi.fn(), fetch: vi.fn() },
        recurrence: { get: { invalidate: vi.fn() } },
      },
    }),
    sharedExpenses: {
      get: { useQuery: mocks.getQuery },
      delete: { useMutation: () => ({ mutateAsync: mocks.deleteMutation }) },
      startDraft: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      deleteDraft: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      recurrence: {
        get: { useQuery: mocks.recurrenceGet },
        set: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        pause: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        resume: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        cancel: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      },
      settlementAwareness: { useQuery: mocks.settlementAwarenessQuery },
      participants: {
        get: { useQuery: mocks.participantsGet },
        prepare: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
        confirm: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
      },
    },
  },
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: mocks.online,
  useOfflineWithoutData: mocks.offlineWithoutData,
  useServerUnreachableWithoutData: mocks.serverUnreachableWithoutData,
}))

vi.mock('@/components/account-preferences-sync', () => ({
  useSyncedAccountPreferences: () => ({ timeZone: 'UTC' }),
}))

vi.mock('@/lib/use-current-account', () => ({
  useCurrentAccount: () => ({ data: { id: 'me' } }),
}))

vi.mock('@/lib/offline/read-hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof OfflineReadHooks>()
  return {
    ...actual,
    useOfflineSharedExpense: mocks.useOfflineSharedExpense,
  }
})

vi.mock('../shared-expense-comments', () => ({
  SharedExpenseComments: () => <div data-testid="shared-expense-comments" />,
}))

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: vi.fn() }),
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
  Navigate: ({ to }: { to: string }) => <div data-testid="navigate">{to}</div>,
  useNavigate: () => vi.fn(),
}))

import { SharedExpenseDetail } from './shared-expense-detail'

function queryResult(overrides?: Record<string, unknown>) {
  return {
    data: undefined,
    isLoading: false,
    isPending: true,
    isPaused: false,
    fetchStatus: 'paused',
    error: null,
    refetch: mocks.refetch,
    ...overrides,
  }
}

function sharedExpenseFixture(
  title = 'Cached dinner',
  options: {
    originalCurrency?: string
    conversionRate?: number
    fxSnapshots?: SharedExpenseFxSnapshot[]
  } = {},
) {
  const expenseDate = new Date('2026-06-01T12:00:00.000Z')
  return {
    id: 'shared-1',
    ledgerId: 'ledger-shared',
    expenseId: 'shared-exp-1',
    currency: '$',
    currencyCode: 'USD',
    createdByAccountId: 'me',
    isDraft: false,
    canEdit: true,
    canDelete: true,
    fxSnapshots: options.fxSnapshots ?? [],
    participants: [
      {
        id: 'lp-1',
        accountId: 'me',
        name: 'Alex',
        image: null,
        removed: false,
        pending: false,
      },
      {
        id: 'lp-2',
        accountId: 'peer',
        name: 'Sam',
        image: null,
        removed: false,
        pending: false,
      },
    ],
    expense: {
      id: 'shared-exp-1',
      version: 1,
      title,
      amount: 3000,
      expenseDate,
      expenseTimeZone: 'UTC',
      categoryId: 'general',
      category: {
        id: 'general',
        grouping: 'Uncategorized',
        name: 'General',
      },
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      originalAmount: null,
      originalCurrency: options.originalCurrency ?? null,
      conversionRate: options.conversionRate ?? null,
      conversionSource: null,
      originType: null,
      recurrenceSequence: null,
      items: [],
      permissions: {
        canEdit: true,
        canDelete: true,
        canManageRecurrence: false,
      },
      createdAt: expenseDate,
      notes: 'Saved locally',
      documents: [],
      paidByList: [{ ledgerParticipantId: 'lp-1', shares: 3000 }],
      paidFor: [
        { ledgerParticipantId: 'lp-1', shares: 1500 },
        { ledgerParticipantId: 'lp-2', shares: 1500 },
      ],
      itemizedRemainder: null,
      recurringSeriesId: null,
      recurringSeries: null,
      recurrence: null,
      previousExpenseId: null,
      nextExpenseId: null,
      createdByAccountId: 'me',
    },
    comments: [],
    activities: [],
  }
}

function offlineReadyResult() {
  return {
    data: { sharedExpense: sharedExpenseFixture('Offline dinner') },
    meta: {
      source: 'download',
      capturedAt: new Date('2026-06-02T00:00:00.000Z'),
      availability: 'ready',
      refreshing: false,
      incompleteGroupCount: 0,
    },
  }
}

describe('SharedExpenseDetail offline and pending states', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.online.mockReturnValue(true)
    mocks.offlineWithoutData.mockReturnValue(false)
    mocks.serverUnreachableWithoutData.mockReturnValue(false)
    mocks.refetch.mockResolvedValue({ data: undefined, isError: false })
    mocks.getQuery.mockReturnValue(queryResult())
    mocks.recurrenceGet.mockReturnValue({
      data: undefined,
      isLoading: false,
      isPending: true,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    })
    mocks.useOfflineSharedExpense.mockReturnValue({
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'loading',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    })
    mocks.settlementAwarenessQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
    })
    mocks.participantsGet.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
      refetch: vi.fn(),
    })
  })

  it('renders an explicit offline card instead of a blank page when offline without data', async () => {
    mocks.online.mockReturnValue(false)
    mocks.offlineWithoutData.mockReturnValue(true)
    const { user } = render(<SharedExpenseDetail sharedExpenseId="shared-1" />)

    expect(screen.getByTestId('offline-empty-state')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Back to home' }),
    ).toHaveAttribute('href', '/')
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(mocks.refetch).toHaveBeenCalledTimes(1)
  })

  it('renders an unreachable card when the API cannot be reached', () => {
    mocks.online.mockReturnValue(false)
    mocks.serverUnreachableWithoutData.mockReturnValue(true)
    render(<SharedExpenseDetail sharedExpenseId="shared-1" />)

    expect(screen.getByTestId('api-error-empty-state')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Try again' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Back to home' }),
    ).toHaveAttribute('href', '/')
  })

  it('handles paused Query v5 requests without data', () => {
    mocks.getQuery.mockReturnValue(
      queryResult({
        isLoading: false,
        isPending: true,
        isPaused: true,
        fetchStatus: 'paused',
      }),
    )
    render(<SharedExpenseDetail sharedExpenseId="shared-1" />)

    expect(screen.getByTestId('offline-empty-state')).toBeInTheDocument()
  })

  it('shows a skeleton while a live request is loading', () => {
    mocks.getQuery.mockReturnValue(
      queryResult({
        isLoading: true,
        isPending: true,
        fetchStatus: 'fetching',
      }),
    )
    const { container } = render(
      <SharedExpenseDetail sharedExpenseId="shared-1" />,
    )

    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(
      0,
    )
    expect(screen.queryByTestId('offline-empty-state')).not.toBeInTheDocument()
  })

  it('renders a downloaded shared expense read-only while offline', () => {
    mocks.online.mockReturnValue(false)
    mocks.useOfflineSharedExpense.mockReturnValue(offlineReadyResult())

    render(<SharedExpenseDetail sharedExpenseId="shared-1" />)

    expect(screen.getAllByText('Offline dinner').length).toBeGreaterThan(0)
    expect(screen.getByText('Saved locally')).toBeInTheDocument()
    expect(screen.getByText('Reconnect to make changes')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Delete' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Edit' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Duplicate' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /repeating schedule/i }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Manage participants' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByTestId('shared-expense-settlement-awareness'),
    ).not.toBeInTheDocument()
    expect(mocks.settlementAwarenessQuery).not.toHaveBeenCalled()
    expect(screen.getByTestId('shared-expense-comments')).toBeInTheDocument()
  })

  it('renders stored FX snapshots and online actions without live FX lookup', async () => {
    const fxSnapshot: SharedExpenseFxSnapshot = {
      from: { currency: '€', currencyCode: 'EUR' },
      to: { currency: '$', currencyCode: 'USD' },
      rate: 1.25,
      source: 'CUSTOM',
      lookupDate: '2026-06-01',
      asOfDate: '2026-06-01',
    }
    mocks.getQuery.mockReturnValue(
      queryResult({
        data: {
          sharedExpense: sharedExpenseFixture('FX dinner', {
            originalCurrency: 'EUR',
            conversionRate: 1.25,
            fxSnapshots: [fxSnapshot],
          }),
        },
        isLoading: false,
        isPending: false,
        fetchStatus: 'idle',
      }),
    )
    mocks.settlementAwarenessQuery.mockReturnValue({
      data: {
        sharedExpenseId: 'shared-1',
        currency: '$',
        currencyCode: 'USD',
        pairs: [
          {
            participantId: 'sp-peer',
            accountId: 'peer',
            name: 'Sam',
            image: null,
            pending: false,
            obligations: { youOwe: 0, peerOwesYou: 1500 },
            friendLedger: {
              groupId: 'grp-me-peer',
              pending: false,
              currency: '$',
              currencyCode: 'USD',
              net: 0,
              projectionComplete: true,
              projectionIssue: null,
              settled: true,
            },
          },
        ],
      },
      isLoading: false,
      isError: false,
      error: null,
    })

    const { user } = render(<SharedExpenseDetail sharedExpenseId="shared-1" />)

    expect(
      screen.getByTestId('shared-expense-fx-stored-preview'),
    ).toBeInTheDocument()
    expect(screen.getByText('Saved exchange rates')).toBeInTheDocument()
    expect(screen.getByText('EUR → USD')).toBeInTheDocument()
    expect(screen.getByText('1 EUR = 1.25 USD')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Duplicate' }),
    ).toBeInTheDocument()
    expect(
      screen.getByTestId('shared-expense-settlement-awareness'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Settled up with Sam in your friend ledger.'),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Manage participants' }),
    ).toBeInTheDocument()
    const recurrenceTrigger = screen.getByRole('button', {
      name: /repeating schedule/i,
    })
    expect(recurrenceTrigger).toBeInTheDocument()
    expect(mocks.recurrenceGet).toHaveBeenLastCalledWith(
      { sharedExpenseId: 'shared-1' },
      expect.objectContaining({ enabled: false }),
    )

    await user.click(recurrenceTrigger)

    expect(mocks.recurrenceGet).toHaveBeenLastCalledWith(
      { sharedExpenseId: 'shared-1' },
      expect.objectContaining({ enabled: true }),
    )
  })

  it('opens participant management for the creator and hides it for non-creators', async () => {
    mocks.getQuery.mockReturnValue(
      queryResult({
        data: { sharedExpense: sharedExpenseFixture('Creator dinner') },
        isLoading: false,
        isPending: false,
        fetchStatus: 'idle',
      }),
    )
    const { user, unmount } = render(
      <SharedExpenseDetail sharedExpenseId="shared-1" />,
    )

    const trigger = screen.getByRole('button', {
      name: 'Manage participants',
    })
    await user.click(trigger)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Add or remove people on this shared expense. Review the updated shares before saving.',
      ),
    ).toBeInTheDocument()
    expect(mocks.participantsGet).toHaveBeenCalledWith(
      { sharedExpenseId: 'shared-1' },
      { enabled: true, retry: false },
    )
    unmount()

    mocks.getQuery.mockReturnValue(
      queryResult({
        data: {
          sharedExpense: {
            ...sharedExpenseFixture('Friend dinner'),
            createdByAccountId: 'other-account',
          },
        },
        isLoading: false,
        isPending: false,
        fetchStatus: 'idle',
      }),
    )
    render(<SharedExpenseDetail sharedExpenseId="shared-1" />)
    expect(
      screen.queryByRole('button', { name: 'Manage participants' }),
    ).not.toBeInTheDocument()
  })

  it.each([
    ['NOT_FOUND code', { data: { code: 'NOT_FOUND' } }],
    ['FORBIDDEN code', { data: { code: 'FORBIDDEN' } }],
    ['403 status', { status: 403 }],
    ['404 status', { status: 404 }],
  ])(
    'never renders cached network or offline data after a %s denial',
    (_label, error) => {
      mocks.getQuery.mockReturnValue(
        queryResult({
          data: { sharedExpense: sharedExpenseFixture('Cached dinner') },
          error,
        }),
      )
      mocks.useOfflineSharedExpense.mockReturnValue(offlineReadyResult())

      render(<SharedExpenseDetail sharedExpenseId="shared-1" />)

      expect(screen.getByTestId('not-found-page')).toBeInTheDocument()
      expect(screen.queryByText('Cached dinner')).not.toBeInTheDocument()
      expect(screen.queryByText('Offline dinner')).not.toBeInTheDocument()
      expect(screen.queryByText('Saved locally')).not.toBeInTheDocument()
      expect(
        screen.queryByTestId('shared-expense-comments'),
      ).not.toBeInTheDocument()
    },
  )

  it('never renders downloaded data when the server denies access without a cached response', () => {
    mocks.getQuery.mockReturnValue(
      queryResult({ data: undefined, error: { data: { code: 'FORBIDDEN' } } }),
    )
    mocks.useOfflineSharedExpense.mockReturnValue(offlineReadyResult())

    render(<SharedExpenseDetail sharedExpenseId="shared-1" />)

    expect(screen.getByTestId('not-found-page')).toBeInTheDocument()
    expect(screen.queryByText('Offline dinner')).not.toBeInTheDocument()
    expect(
      screen.queryByTestId('shared-expense-comments'),
    ).not.toBeInTheDocument()
  })
})
