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
  getSetData: vi.fn(),
  getInvalidate: vi.fn(),
  listForFriendInvalidate: vi.fn(),
  friendsInvalidate: vi.fn(),
  groupsInvalidate: vi.fn(),
  accountGroupsInvalidate: vi.fn(),
  overviewGetInvalidate: vi.fn(),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      invalidate: vi.fn(),
      sharedExpenses: {
        get: {
          invalidate: mocks.getInvalidate,
          setData: mocks.getSetData,
        },
        listForFriend: { invalidate: mocks.listForFriendInvalidate },
        friends: { invalidate: mocks.friendsInvalidate },
      },
      groups: { invalidate: mocks.groupsInvalidate },
      account: { groups: { invalidate: mocks.accountGroupsInvalidate } },
      overview: { get: { invalidate: mocks.overviewGetInvalidate } },
    }),
    sharedExpenses: {
      get: { useQuery: mocks.getQuery },
      delete: { useMutation: () => ({ mutateAsync: mocks.deleteMutation }) },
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
    mocks.getSetData.mockReset()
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
  })

  it('clears the cached detail and invalidates lists before navigating home after delete', async () => {
    const fixture = savedSharedExpense()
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

    expect(mocks.getSetData).toHaveBeenCalledWith(
      { sharedExpenseId: 'shared-1' },
      expect.any(Function),
    )
    const updater = mocks.getSetData.mock.calls[0]?.[1] as (
      old: unknown,
    ) => unknown
    expect(updater({ sharedExpense: fixture.sharedExpense })).toBeUndefined()
    expect(mocks.listForFriendInvalidate).toHaveBeenCalled()
    expect(mocks.friendsInvalidate).toHaveBeenCalled()
    expect(mocks.groupsInvalidate).toHaveBeenCalled()
    expect(mocks.accountGroupsInvalidate).toHaveBeenCalled()
    expect(mocks.overviewGetInvalidate).toHaveBeenCalled()
    expect(mocks.getInvalidate).not.toHaveBeenCalled()
    expect(mocks.getSetData.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0]!,
    )
  })
})
