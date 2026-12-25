import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  getQuery: vi.fn(),
  deleteMutation: vi.fn(),
  online: vi.fn(() => true),
  offlineWithoutData: vi.fn(() => false),
  serverUnreachableWithoutData: vi.fn(() => false),
  refetch: vi.fn(),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      invalidate: vi.fn(),
      sharedExpenses: { get: { invalidate: vi.fn() } },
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
  useSyncedAccountPreferences: () => ({ timeZone: 'UTC' }),
}))

vi.mock('@/lib/use-current-account', () => ({
  useCurrentAccount: () => ({ data: { id: 'me' } }),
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

describe('SharedExpenseDetail offline and pending states', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.online.mockReturnValue(true)
    mocks.offlineWithoutData.mockReturnValue(false)
    mocks.serverUnreachableWithoutData.mockReturnValue(false)
    mocks.refetch.mockResolvedValue({ data: undefined, isError: false })
    mocks.getQuery.mockReturnValue(queryResult())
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
})
