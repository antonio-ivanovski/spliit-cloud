import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  group: vi.fn(),
  account: vi.fn(),
  online: vi.fn(() => true),
  listForFriend: vi.fn(),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    sharedExpenses: {
      listForFriend: {
        useQuery: mocks.listForFriend,
      },
    },
  },
}))

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: mocks.group,
}))

vi.mock('@/lib/use-current-account', () => ({
  useCurrentAccount: mocks.account,
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: mocks.online,
}))

vi.mock('@/components/account-preferences-sync', () => ({
  useSyncedAccountPreferences: () => ({ timeZone: 'UTC' }),
}))

vi.mock('@tanstack/react-router', () => ({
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

import { FriendLedgerSharedExpenses } from './friend-ledger-shared-expenses'

function sharedExpenseRow() {
  return {
    id: 'shared-1',
    title: 'Road trip fuel',
    amount: 3000,
    expenseDate: new Date('2026-06-01T12:00:00.000Z'),
    categoryId: 'transportation',
    currency: '$',
    currencyCode: 'USD',
    paidByList: [],
    paidFor: [],
    participants: [
      {
        id: 'sp-me',
        accountId: 'me',
        name: 'Alex',
        image: null,
        removed: false,
      },
      {
        id: 'sp-peer',
        accountId: 'peer',
        name: 'Sam',
        image: null,
        removed: false,
      },
    ],
    yourShare: 1500,
  }
}

function setFriendGroup() {
  mocks.group.mockReturnValue({
    group: {
      groupType: 'FRIEND',
      members: [
        { accountId: 'me', status: 'ACTIVE' },
        { accountId: 'peer', status: 'ACTIVE' },
      ],
    },
  })
  mocks.account.mockReturnValue({ data: { id: 'me' } })
}

describe('FriendLedgerSharedExpenses', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.online.mockReturnValue(true)
    setFriendGroup()
    mocks.listForFriend.mockReturnValue({
      data: { sharedExpenses: [sharedExpenseRow()] },
      isLoading: false,
      isError: false,
    })
  })

  it('loads the peer shared expenses in a FRIEND ledger and links to the detail page', () => {
    render(<FriendLedgerSharedExpenses />)

    expect(mocks.listForFriend).toHaveBeenCalledWith(
      { friendAccountId: 'peer' },
      { enabled: true, retry: false },
    )
    expect(screen.getByText('Shared expenses')).toBeInTheDocument()
    const card = screen.getByTestId('friend-shared-expense-shared-1')
    expect(card).toHaveAttribute('href', '/shared-expenses/shared-1')
    expect(card).toHaveTextContent('Road trip fuel')
    expect(card).toHaveTextContent('$30.00')
    expect(card).toHaveTextContent('Your share: $15.00')
    expect(card).toHaveTextContent('Split with Alex, Sam')
  })

  it('hides the section when there are no shared expenses', () => {
    mocks.listForFriend.mockReturnValue({
      data: { sharedExpenses: [] },
      isLoading: false,
      isError: false,
    })
    const { container } = render(<FriendLedgerSharedExpenses />)

    expect(container).toBeEmptyDOMElement()
  })

  it('does not query or render for non-FRIEND groups', () => {
    mocks.group.mockReturnValue({
      group: { groupType: 'GROUP', members: [] },
    })
    const { container } = render(<FriendLedgerSharedExpenses />)

    expect(mocks.listForFriend).not.toHaveBeenCalled()
    expect(container).toBeEmptyDOMElement()
  })

  it('stays hidden offline', () => {
    mocks.online.mockReturnValue(false)
    const { container } = render(<FriendLedgerSharedExpenses />)

    expect(mocks.listForFriend).toHaveBeenCalledWith(
      { friendAccountId: 'peer' },
      { enabled: false, retry: false },
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('does not query when the current account is not an active member', () => {
    mocks.group.mockReturnValue({
      group: {
        groupType: 'FRIEND',
        members: [
          { accountId: 'peer', status: 'ACTIVE' },
          { accountId: 'me', status: 'PENDING' },
        ],
      },
    })
    const { container } = render(<FriendLedgerSharedExpenses />)

    expect(mocks.listForFriend).not.toHaveBeenCalled()
    expect(container).toBeEmptyDOMElement()
  })

  it('formats dates in the expense timezone with an account timezone fallback', () => {
    mocks.listForFriend.mockReturnValue({
      data: {
        sharedExpenses: [
          {
            ...sharedExpenseRow(),
            id: 'shared-tz',
            expenseDate: new Date('2026-06-01T01:00:00.000Z'),
            expenseTimeZone: 'America/Los_Angeles',
          },
          {
            ...sharedExpenseRow(),
            id: 'shared-fallback',
            expenseDate: new Date('2026-06-01T01:00:00.000Z'),
          },
        ],
      },
      isLoading: false,
      isError: false,
    })
    render(<FriendLedgerSharedExpenses />)

    expect(
      screen.getByTestId('friend-shared-expense-shared-tz'),
    ).toHaveTextContent('May 31, 2026')
    expect(
      screen.getByTestId('friend-shared-expense-shared-fallback'),
    ).toHaveTextContent('Jun 1, 2026')
  })
})
