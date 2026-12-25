import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  clients: [] as Array<{
    consentId: string
    name: string | null
    scopes: string[]
    authorizedAt: string | null
  }>,
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      account: { authorizedClients: { invalidate: vi.fn() } },
    }),
    account: {
      authorizedClients: {
        useQuery: () => ({
          data: { clients: mocks.clients },
          isPending: false,
          isError: false,
        }),
      },
      revokeAuthorizedClient: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false }),
      },
    },
  },
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: () => true,
}))

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: vi.fn() }),
}))

import '@testing-library/jest-dom/vitest'
import { AuthorizedClients } from './authorized-clients'

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  }))
  mocks.clients = [
    {
      consentId: 'consent-1',
      name: 'ChatGPT',
      scopes: [
        'openid',
        'spliit:groups:read',
        'spliit:shared-expenses:read',
        'spliit:shared-expenses:manage',
        'spliit:shared-expenses:delete',
      ],
      authorizedAt: '2026-07-29T00:00:00.000Z',
    },
  ]
})

describe('AuthorizedClients', () => {
  it('labels shared-expense scopes instead of showing raw scope names', () => {
    render(<AuthorizedClients />)

    expect(screen.getByText('Read groups')).toBeInTheDocument()
    expect(screen.getByText('Read shared expenses')).toBeInTheDocument()
    expect(screen.getByText('Manage shared expenses')).toBeInTheDocument()
    expect(screen.getByText('Delete shared expenses')).toBeInTheDocument()
    expect(
      screen.queryByText('spliit:shared-expenses:read'),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText('spliit:shared-expenses:manage'),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText('spliit:shared-expenses:delete'),
    ).not.toBeInTheDocument()
  })
})
