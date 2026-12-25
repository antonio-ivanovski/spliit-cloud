import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen, waitFor, within } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  friendsQuery: vi.fn(),
  startDraft: vi.fn(),
  navigate: vi.fn(),
  toast: vi.fn(),
  online: vi.fn(() => true),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    sharedExpenses: {
      friends: {
        useQuery: mocks.friendsQuery,
      },
      startDraft: {
        useMutation: () => ({
          mutateAsync: mocks.startDraft,
          isPending: false,
        }),
      },
    },
  },
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: mocks.online,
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
  useNavigate: () => mocks.navigate,
}))

import { NewSharedExpense } from '@/app/shared-expenses/new/new-shared-expense'

function friendsResult(
  overrides?: Partial<{
    isLoading: boolean
    error: unknown
    data: unknown
  }>,
) {
  return {
    data: {
      groups: [
        {
          currency: '$',
          currencyCode: 'USD',
          friends: [
            {
              accountId: 'alice',
              name: 'Alice',
              image: null,
              friendGroupId: 'fg-1',
            },
            {
              accountId: 'bob',
              name: 'Bob',
              image: null,
              friendGroupId: 'fg-2',
            },
          ],
        },
        {
          currency: '€',
          currencyCode: 'EUR',
          friends: [
            {
              accountId: 'clara',
              name: 'Clara',
              image: null,
              friendGroupId: 'fg-3',
            },
          ],
        },
      ],
    },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
    ...overrides,
  }
}

describe('NewSharedExpense', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.online.mockReturnValue(true)
    mocks.friendsQuery.mockReturnValue(friendsResult())
    mocks.startDraft.mockResolvedValue({
      id: 'shared-1',
      ledgerId: 'ledger-1',
      currency: '$',
      currencyCode: 'USD',
      participants: [],
    })
  })

  it('shows loading skeletons while friends load', () => {
    mocks.friendsQuery.mockReturnValue(
      friendsResult({ data: undefined, isLoading: true }),
    )
    const { container } = render(<NewSharedExpense />)

    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(
      0,
    )
  })

  it('links to friend creation when there are no shareable friends', () => {
    mocks.friendsQuery.mockReturnValue(friendsResult({ data: { groups: [] } }))
    render(<NewSharedExpense />)

    expect(
      screen.getByRole('button', { name: 'Create a friend ledger' }),
    ).toHaveAttribute('href', '/friends/create')
  })

  it('starts a draft with the selected friends and navigates to the form', async () => {
    const { user } = render(<NewSharedExpense />)

    const alice = screen.getByRole('checkbox', { name: 'Alice' })
    await user.click(alice)
    expect(screen.getByText('Selected friends: 1')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() => expect(mocks.startDraft).toHaveBeenCalledTimes(1))
    expect(mocks.startDraft).toHaveBeenCalledWith({
      requestId: expect.any(String),
      friendAccountIds: ['alice'],
    })
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/shared-expenses/$sharedExpenseId/edit',
      params: { sharedExpenseId: 'shared-1' },
      search: { returnTo: '/shared-expenses/new' },
    })
  })

  it('clears selected friends with the Clear button', async () => {
    const { user } = render(<NewSharedExpense />)

    await user.click(screen.getByRole('checkbox', { name: 'Alice' }))
    expect(screen.getByRole('checkbox', { name: 'Alice' })).toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.getByText('Selected friends: 0')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('changes currency tabs and clears selected friends from the previous currency', async () => {
    const { user } = render(<NewSharedExpense />)

    await user.click(screen.getByRole('checkbox', { name: 'Alice' }))
    expect(screen.getByText('Selected friends: 1')).toBeInTheDocument()

    const tabs = screen.getByRole('tablist')
    await user.click(within(tabs).getByRole('tab', { name: 'EUR' }))

    expect(screen.getByText('Selected friends: 0')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Clara' })).toBeInTheDocument()
    expect(
      screen.queryByRole('checkbox', { name: 'Alice' }),
    ).not.toBeInTheDocument()
  })

  it('disables Continue with an offline reason', () => {
    mocks.online.mockReturnValue(false)
    render(<NewSharedExpense />)

    const continueButton = screen.getByRole('button', { name: 'Continue' })
    expect(continueButton).toBeDisabled()
    expect(continueButton).toHaveAttribute('title', 'Reconnect to make changes')
    expect(screen.getByRole('checkbox', { name: 'Alice' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    const tabs = screen.getByRole('tablist')
    expect(within(tabs).getByRole('tab', { name: 'EUR' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled()
    for (const back of [
      screen.getByRole('button', { name: 'Back to home' }),
      screen.getByRole('button', { name: 'Back' }),
    ]) {
      expect(back).not.toHaveAttribute('aria-disabled', 'true')
      expect(back).toHaveAttribute('href', '/')
    }
  })

  it('disables picker controls while starting a draft', async () => {
    let resolveDraft: (value: unknown) => void = () => {}
    mocks.startDraft.mockReturnValue(
      new Promise((resolve) => {
        resolveDraft = resolve
      }),
    )
    const { user } = render(<NewSharedExpense />)

    await user.click(screen.getByRole('checkbox', { name: 'Alice' }))
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Creating draft/ }),
      ).toBeDisabled(),
    )
    expect(screen.getByRole('checkbox', { name: 'Alice' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled()
    const tabs = screen.getByRole('tablist')
    expect(within(tabs).getByRole('tab', { name: 'EUR' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    for (const back of screen.getAllByRole('button', {
      name: 'Back to home',
    })) {
      expect(back).toHaveAttribute('aria-disabled', 'true')
    }
    expect(screen.getByRole('button', { name: 'Back' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )

    resolveDraft({
      id: 'shared-1',
      ledgerId: 'ledger-1',
      currency: '$',
      currencyCode: 'USD',
      participants: [],
    })
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1))
  })

  it('keeps the selection and reports draft errors', async () => {
    mocks.startDraft.mockRejectedValue(new Error('Currency mismatch'))
    const { user } = render(<NewSharedExpense />)

    await user.click(screen.getByRole('checkbox', { name: 'Alice' }))
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith({
        description: 'Currency mismatch',
        variant: 'destructive',
      }),
    )
    expect(screen.getByText('Selected friends: 1')).toBeInTheDocument()
  })
})
