import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen, waitFor } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  friendsQuery: vi.fn(),
  startDraft: vi.fn(),
  navigate: vi.fn(),
  toast: vi.fn(),
  online: vi.fn(() => true),
  account: vi.fn(() => ({ data: { id: 'me' } })),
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

vi.mock('@/lib/use-current-account', () => ({
  useCurrentAccount: mocks.account,
}))

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    search,
    children,
    ...props
  }: {
    to: string
    search?: Record<string, string | number | boolean | null | undefined>
    children: ReactNode
    [key: string]: unknown
  }) => {
    const query = search
      ? new URLSearchParams(
          Object.entries(search).flatMap(([key, value]) =>
            value == null ? [] : [[key, String(value)]],
          ),
        ).toString()
      : ''
    return (
      <a href={query ? `${to}?${query}` : to} {...props}>
        {children}
      </a>
    )
  },
  useNavigate: () => mocks.navigate,
}))

import { NewSharedExpense } from '@/app/shared-expenses/new/new-shared-expense'

function friendsResult(
  overrides?: Partial<{
    isLoading: boolean
    error: unknown
    data: unknown
    refetch: ReturnType<typeof vi.fn>
  }>,
) {
  return {
    data: {
      friends: [
        {
          friendGroupId: 'fg-1',
          accountId: 'alice',
          name: 'Alice',
          image: null,
          currency: '$',
          currencyCode: 'USD',
          pending: false,
        },
        {
          friendGroupId: 'fg-2',
          accountId: 'bob',
          name: 'Bob',
          image: null,
          currency: '$',
          currencyCode: 'USD',
          pending: false,
        },
        {
          friendGroupId: 'fg-3',
          accountId: 'clara',
          name: 'Clara',
          image: null,
          currency: '€',
          currencyCode: 'EUR',
          pending: false,
        },
        {
          friendGroupId: 'fg-4',
          accountId: null,
          name: 'Dana',
          image: null,
          currency: '£',
          currencyCode: 'GBP',
          pending: true,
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
    window.sessionStorage.clear()
    window.localStorage.clear()
    mocks.online.mockReturnValue(true)
    mocks.account.mockReturnValue({ data: { id: 'me' } })
    mocks.friendsQuery.mockReturnValue(friendsResult())
    mocks.navigate.mockResolvedValue(undefined)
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

  it('links to friend ledger creation when there are no shareable friends', () => {
    mocks.friendsQuery.mockReturnValue(friendsResult({ data: { friends: [] } }))
    render(<NewSharedExpense />)

    expect(
      screen.getByRole('button', { name: 'Create a friend ledger' }),
    ).toHaveAttribute(
      'href',
      '/friends/create?returnTo=%2Fshared-expenses%2Fnew',
    )
  })

  it('lists active and invited friends with their ledger currency in one flat list', () => {
    render(<NewSharedExpense />)

    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Alice' })).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: 'Bob' })).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: 'Clara' })).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: 'Dana' })).toBeEnabled()
    expect(screen.getByText('Invited')).toBeInTheDocument()
    expect(screen.getAllByText('USD')).toHaveLength(2)
    expect(screen.getByText('EUR')).toBeInTheDocument()
    expect(screen.getByText('GBP')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add friend' })).toHaveAttribute(
      'href',
      '/friends/create?returnTo=%2Fshared-expenses%2Fnew',
    )
  })

  it('filters the flat friend list by name or ledger currency and can clear the search', async () => {
    const { user } = render(<NewSharedExpense />)
    const search = screen.getByRole('searchbox', { name: 'Search friends' })

    await user.type(search, 'clara')
    expect(screen.getByRole('checkbox', { name: 'Clara' })).toBeInTheDocument()
    expect(
      screen.queryByRole('checkbox', { name: 'Alice' }),
    ).not.toBeInTheDocument()

    await user.clear(search)
    await user.type(search, 'gbp')
    expect(screen.getByRole('checkbox', { name: 'Dana' })).toBeInTheDocument()
    expect(
      screen.queryByRole('checkbox', { name: 'Alice' }),
    ).not.toBeInTheDocument()

    await user.clear(search)
    await user.type(search, 'mallory')
    expect(screen.getByText('No friends match "mallory".')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show all friends' }))
    expect(screen.getByRole('checkbox', { name: 'Alice' })).toBeInTheDocument()
  })

  it('records a single selected friend directly in their ledger form without a draft', async () => {
    const { user } = render(<NewSharedExpense />)

    await user.click(screen.getByRole('checkbox', { name: 'Dana' }))
    expect(
      screen.getByText(
        'This expense will be recorded directly in your friend ledger with Dana.',
      ),
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/groups/$groupId/expenses/create',
        params: { groupId: 'fg-4' },
      }),
    )
    expect(mocks.startDraft).not.toHaveBeenCalled()
  })

  it('lets multiple friends share one expense in any supported currency, even across same-currency ledgers', async () => {
    const { user } = render(<NewSharedExpense />)

    await user.click(screen.getByRole('checkbox', { name: 'Alice' }))
    await user.click(screen.getByRole('checkbox', { name: 'Bob' }))

    const currencySelector = screen.getByRole('combobox', {
      name: 'Expense currency',
    })
    expect(currencySelector).toHaveTextContent('US Dollar (USD)')
    await user.click(currencySelector)
    await user.click(
      screen.getByRole('option', { name: /Japanese Yen \(JPY\)/ }),
    )

    await user.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() => expect(mocks.startDraft).toHaveBeenCalledTimes(1))
    expect(mocks.startDraft).toHaveBeenCalledWith({
      requestId: expect.any(String),
      friendGroupIds: ['fg-1', 'fg-2'],
      currencyCode: 'JPY',
    })
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/shared-expenses/$sharedExpenseId/edit',
      params: { sharedExpenseId: 'shared-1' },
      search: { returnTo: '/shared-expenses/new' },
    })
  })

  it('preserves the selection when returning to the picker with Back', async () => {
    const first = render(<NewSharedExpense />)

    await first.user.click(screen.getByRole('checkbox', { name: 'Alice' }))
    await first.user.click(screen.getByRole('checkbox', { name: 'Clara' }))
    first.unmount()

    render(<NewSharedExpense />)

    expect(screen.getByRole('checkbox', { name: 'Alice' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Clara' })).toBeChecked()
    expect(screen.getByText('Selected friends: 2')).toBeInTheDocument()
  })

  it('remembers successful multi-friend combinations and applies them again', async () => {
    const first = render(<NewSharedExpense />)

    await first.user.click(screen.getByRole('checkbox', { name: 'Alice' }))
    await first.user.click(screen.getByRole('checkbox', { name: 'Bob' }))
    await first.user.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1))
    first.unmount()

    const second = render(<NewSharedExpense />)
    const combination = screen.getByRole('button', { name: 'Alice + Bob' })
    expect(combination).toBeInTheDocument()

    await second.user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.getByText('Selected friends: 0')).toBeInTheDocument()

    await second.user.click(combination)
    expect(screen.getByRole('checkbox', { name: 'Alice' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Bob' })).toBeChecked()
    expect(screen.getByText('Selected friends: 2')).toBeInTheDocument()
  })

  it('scopes saved selection and recent combinations to the active account', async () => {
    const first = render(<NewSharedExpense />)

    await first.user.click(screen.getByRole('checkbox', { name: 'Alice' }))
    await first.user.click(screen.getByRole('checkbox', { name: 'Bob' }))
    await first.user.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1))
    first.unmount()

    mocks.account.mockReturnValue({ data: { id: 'other-account' } })
    const other = render(<NewSharedExpense />)
    expect(screen.getByRole('checkbox', { name: 'Alice' })).not.toBeChecked()
    expect(
      screen.queryByRole('button', { name: 'Alice + Bob' }),
    ).not.toBeInTheDocument()
    other.unmount()

    mocks.account.mockReturnValue({ data: { id: 'me' } })
    render(<NewSharedExpense />)
    expect(screen.getByRole('checkbox', { name: 'Alice' })).toBeChecked()
    expect(
      screen.getByRole('button', { name: 'Alice + Bob' }),
    ).toBeInTheDocument()
  })

  it('disables picker controls and add-friend navigation offline while keeping Back available', () => {
    mocks.online.mockReturnValue(false)
    render(<NewSharedExpense />)

    const continueButton = screen.getByRole('button', { name: 'Continue' })
    expect(continueButton).toBeDisabled()
    expect(continueButton).toHaveAttribute('title', 'Reconnect to make changes')
    expect(screen.getByRole('checkbox', { name: 'Alice' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Add friend' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    for (const back of [
      screen.getByRole('button', { name: 'Back to home' }),
      screen.getByRole('button', { name: 'Back' }),
    ]) {
      expect(back).not.toHaveAttribute('aria-disabled', 'true')
      expect(back).toHaveAttribute('href', '/')
    }
  })

  it('disables picker controls while a multi-friend draft is starting', async () => {
    let resolveDraft: (value: unknown) => void = () => {}
    mocks.startDraft.mockReturnValue(
      new Promise((resolve) => {
        resolveDraft = resolve
      }),
    )
    const { user } = render(<NewSharedExpense />)

    await user.click(screen.getByRole('checkbox', { name: 'Alice' }))
    await user.click(screen.getByRole('checkbox', { name: 'Bob' }))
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
    expect(screen.getByRole('button', { name: 'Add friend' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(
      screen.getByRole('searchbox', { name: 'Search friends' }),
    ).toBeDisabled()
    expect(
      screen.getByRole('combobox', { name: 'Expense currency' }),
    ).toBeDisabled()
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
    await user.click(screen.getByRole('checkbox', { name: 'Bob' }))
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith({
        description: 'Currency mismatch',
        variant: 'destructive',
      }),
    )
    expect(screen.getByRole('checkbox', { name: 'Alice' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Bob' })).toBeChecked()
    expect(screen.getByText('Selected friends: 2')).toBeInTheDocument()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('reports a load error and retries', async () => {
    const refetch = vi.fn()
    mocks.friendsQuery.mockReturnValue(
      friendsResult({
        data: undefined,
        error: new Error('boom'),
        refetch,
      }),
    )
    const { user } = render(<NewSharedExpense />)

    expect(screen.getByRole('alert')).toHaveTextContent(
      "Couldn't load your friends.",
    )
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(refetch).toHaveBeenCalledTimes(1)
  })
})
