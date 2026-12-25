import type * as TanstackQuery from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen, waitFor } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  getQuery: vi.fn(),
  deleteMutation: vi.fn(),
  navigate: vi.fn(),
  toast: vi.fn(),
  online: vi.fn(() => true),
  offlineWithoutData: vi.fn(() => false),
  serverUnreachableWithoutData: vi.fn(() => false),
  getRemoveQueries: vi.fn(),
  getInvalidate: vi.fn(),
  listInvalidate: vi.fn(),
  listForFriendInvalidate: vi.fn(),
  friendsInvalidate: vi.fn(),
  groupsInvalidate: vi.fn(),
  accountGroupsInvalidate: vi.fn(),
  overviewGetInvalidate: vi.fn(),
  recurrenceGet: vi.fn(),
}))

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof TanstackQuery>()
  return {
    ...actual,
    useQueryClient: () => ({ removeQueries: mocks.getRemoveQueries }),
  }
})

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      invalidate: vi.fn(),
      sharedExpenses: {
        get: {
          invalidate: mocks.getInvalidate,
        },
        list: { invalidate: mocks.listInvalidate },
        listForFriend: { invalidate: mocks.listForFriendInvalidate },
        friends: {
          invalidate: mocks.friendsInvalidate,
          fetch: vi.fn(),
        },
        recurrence: { get: { invalidate: vi.fn() } },
      },
      groups: { invalidate: mocks.groupsInvalidate },
      account: { groups: { invalidate: mocks.accountGroupsInvalidate } },
      overview: { get: { invalidate: mocks.overviewGetInvalidate } },
    }),
    sharedExpenses: {
      get: {
        useQuery: mocks.getQuery,
        _def: () => ({ path: ['sharedExpenses', 'get'] }),
      },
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
      settlementAwareness: {
        useQuery: () => ({
          data: undefined,
          isLoading: false,
          isError: false,
          error: null,
        }),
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
  useSyncedAccountPreferences: () => ({
    timeZone: 'UTC',
    destructiveConfirmationLevel: 'standard',
  }),
}))

vi.mock('@/lib/use-current-account', () => ({
  useCurrentAccount: () => ({ data: { id: 'me' } }),
}))

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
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
  useNavigate: () => mocks.navigate,
}))

vi.mock('../shared-expense-comments', () => ({
  SharedExpenseComments: () => <div />,
}))

import { SharedExpenseDetail } from './shared-expense-detail'

function savedSharedExpense() {
  const expense = {
    id: 'shared-1',
    version: 1,
    title: 'Dinner',
    amount: 3000,
    expenseDate: new Date('2026-06-01T12:00:00.000Z'),
    expenseTimeZone: 'UTC',
    categoryId: 'general',
    category: { id: 'general', grouping: 'Uncategorized', name: 'General' },
    splitMode: 'EVENLY',
    paidBySplitMode: 'BY_AMOUNT',
    originalAmount: null,
    originalCurrency: null,
    conversionRate: null,
    conversionSource: null,
    originType: null,
    recurrenceSequence: null,
    items: [],
    permissions: { canEdit: true, canDelete: true, canManageRecurrence: false },
    createdAt: new Date('2026-06-01T12:00:00.000Z'),
    notes: null,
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
  }
  return {
    sharedExpense: {
      id: 'shared-1',
      ledgerId: 'ledger-1',
      expenseId: 'shared-1',
      currency: '$',
      currencyCode: 'USD',
      createdByAccountId: 'me',
      isDraft: false,
      canEdit: true,
      canDelete: true,
      participants: [
        {
          id: 'lp-1',
          accountId: 'me',
          name: 'Alex',
          image: null,
          removed: false,
        },
        {
          id: 'lp-2',
          accountId: 'peer',
          name: 'Sam',
          image: null,
          removed: false,
        },
      ],
      expense,
    },
    expense,
  }
}

describe('SharedExpenseDetail delete cache cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.online.mockReturnValue(true)
    mocks.offlineWithoutData.mockReturnValue(false)
    mocks.serverUnreachableWithoutData.mockReturnValue(false)
    mocks.deleteMutation.mockResolvedValue({})
    mocks.navigate.mockResolvedValue(undefined)
    mocks.getRemoveQueries.mockReset()
    const fixture = savedSharedExpense()
    mocks.getQuery.mockReturnValue({
      data: { sharedExpense: fixture.sharedExpense },
      isLoading: false,
      isPending: false,
      isPaused: false,
      fetchStatus: 'idle',
      error: null,
      refetch: vi.fn(),
    })
    mocks.recurrenceGet.mockReturnValue({
      data: undefined,
      isLoading: false,
      isPending: true,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    })
  })

  it('removes the cached detail and invalidates lists before navigating home after delete', async () => {
    const { user } = render(<SharedExpenseDetail sharedExpenseId="shared-1" />)

    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await user.click(await screen.findByRole('button', { name: 'Yes' }))

    await waitFor(() =>
      expect(mocks.deleteMutation).toHaveBeenCalledWith({
        sharedExpenseId: 'shared-1',
      }),
    )
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({ to: '/', replace: true }),
    )

    expect(mocks.getRemoveQueries).toHaveBeenCalledTimes(1)
    expect(mocks.getRemoveQueries).toHaveBeenCalledWith({
      queryKey: [
        ['sharedExpenses', 'get'],
        { input: { sharedExpenseId: 'shared-1' }, type: 'query' },
      ],
      exact: true,
    })
    expect(mocks.listInvalidate).toHaveBeenCalled()
    expect(mocks.listForFriendInvalidate).toHaveBeenCalled()
    expect(mocks.friendsInvalidate).toHaveBeenCalled()
    expect(mocks.groupsInvalidate).toHaveBeenCalled()
    expect(mocks.accountGroupsInvalidate).toHaveBeenCalled()
    expect(mocks.overviewGetInvalidate).toHaveBeenCalled()
    expect(mocks.getInvalidate).not.toHaveBeenCalled()
    expect(mocks.getRemoveQueries.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0]!,
    )
  })
})
