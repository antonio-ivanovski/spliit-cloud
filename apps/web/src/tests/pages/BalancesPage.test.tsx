import { beforeEach, describe, expect, it, vi } from 'vitest'

import BalancesAndSettlements from '@/app/groups/[groupId]/balances/balances-and-settlements'
import { render, screen } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  search: {} as Record<string, unknown>,
  useCurrentGroup: vi.fn(),
  useIsReadOnlyGroupViewer: vi.fn(() => false),
  balancesList: vi.fn(),
  subgroupsList: vi.fn(),
  offlineBalances: vi.fn(),
  mutateAsync: vi.fn(),
  invalidateBalances: vi.fn(),
  toast: vi.fn(),
  accessSearch: {
    linkInviteToken: undefined as string | undefined,
    viewKey: undefined as string | undefined,
  },
}))

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: mocks.useCurrentGroup,
  useCurrentGroupOrNull: () => null,
  useIsReadOnlyGroupViewer: mocks.useIsReadOnlyGroupViewer,
}))

vi.mock('@/app/groups/[groupId]/use-group-access-search', () => ({
  useGroupAccessSearch: () => mocks.accessSearch,
}))

vi.mock('@/app/groups/[groupId]/expenses/expense-mutation-hooks', () => ({
  useCreateExpenseMutation: () => ({
    mutateAsync: mocks.mutateAsync,
    isPending: false,
  }),
}))

vi.mock('@/lib/offline/read-hooks', () => ({
  useOfflineBalances: (...args: unknown[]) => mocks.offlineBalances(...args),
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: () => true,
  useOfflineWithoutData: () => false,
  useServerUnreachableWithoutData: () => false,
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    groups: {
      balances: {
        list: {
          useQuery: (...args: unknown[]) => mocks.balancesList(...args),
        },
      },
      subgroups: {
        list: {
          useQuery: (...args: unknown[]) => mocks.subgroupsList(...args),
        },
      },
    },
    useUtils: () => ({
      groups: { balances: { invalidate: mocks.invalidateBalances } },
    }),
  },
}))

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}))

vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({ useSearch: () => mocks.search }),
  useNavigate: () => mocks.navigate,
  useRouter: () => ({}),
  Link: ({
    to,
    search,
    children,
    ...props
  }: {
    to: string
    search?: unknown
    children?: React.ReactNode
    [key: string]: unknown
  }) => (
    <a href={to} data-search={JSON.stringify(search)} {...props}>
      {children}
    </a>
  ),
}))

const participants = [
  { id: 'alice', name: 'Alice' },
  { id: 'bob', name: 'Bob' },
  { id: 'carol', name: 'Carol' },
]

function makeGroup(overrides: Record<string, unknown> = {}) {
  return {
    id: 'group-1',
    name: 'Trip',
    information: null,
    archived: false,
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    currency: 'EUR',
    currencyCode: 'EUR',
    defaultEntryCurrencyCode: null,
    defaultSettlementView: 'SIMPLIFIED',
    ledger: {
      id: 'ledger-1',
      currency: 'EUR',
      currencyCode: 'EUR',
      groupId: 'group-1',
      createdAt: new Date('2025-01-01'),
      updatedAt: new Date('2025-01-01'),
    },
    participants: participants.map((participant, index) => ({
      ...participant,
      ledgerId: 'ledger-1',
      groupId: 'group-1',
      active: true,
      order: index,
      account: null,
    })),
    members: [],
    invitations: [],
    ...overrides,
  } as never
}

function makeBalances(overrides: Record<string, unknown> = {}) {
  const simplified = [{ from: 'carol', to: 'alice', amount: 1000 }]
  return {
    balances: {
      alice: { paid: 1000, paidFor: 0, total: 1000 },
      bob: { paid: 0, paidFor: 0, total: 0 },
      carol: { paid: 0, paidFor: 1000, total: -1000 },
    },
    suggestedSettlements: simplified,
    directSettlements: [
      { from: 'alice', to: 'bob', amount: 1000 },
      { from: 'bob', to: 'carol', amount: 1000 },
    ],
    currencyBalances: [],
    participants: participants.map((participant) => ({
      ...participant,
      removed: false,
    })),
    settlement: {
      subgroup: { units: [], legs: [], hasInternalBalances: false },
      individual: {
        suggestedSettlements: simplified,
        policy: 'standard',
      },
    },
    ...overrides,
  }
}

function setup({
  group = makeGroup(),
  balances = makeBalances(),
  search = {},
  subgroups = { enabled: false, subgroups: [] },
  offline,
}: {
  group?: unknown
  balances?: unknown
  search?: Record<string, unknown>
  subgroups?: unknown
  offline?: { balances: unknown; dirtySince: null }
}) {
  mocks.search = search
  mocks.useCurrentGroup.mockReturnValue({
    isLoading: false,
    groupId: 'group-1',
    group,
    displayName: 'Trip',
    currentLedgerParticipantId: null,
    currentMember: null,
    currentInvitation: null,
    linkInviteState: null,
  })
  mocks.useIsReadOnlyGroupViewer.mockReturnValue(false)
  mocks.balancesList.mockReturnValue({
    data: offline ? undefined : balances,
    isLoading: false,
    refetch: vi.fn(),
  })
  mocks.subgroupsList.mockReturnValue({
    data: subgroups,
    isLoading: false,
  })
  mocks.offlineBalances.mockReturnValue({
    data: offline,
    meta: offline
      ? {
          source: 'download',
          availability: 'ready',
          refreshing: false,
          capturedAt: new Date('2025-01-01'),
          incompleteGroupCount: 0,
          freshness: 'fresh',
        }
      : {
          source: 'network',
          availability: 'loading',
          refreshing: false,
          capturedAt: null,
          incompleteGroupCount: 0,
        },
  })
}

describe('BalancesAndSettlements', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    mocks.invalidateBalances.mockResolvedValue(undefined)
  })

  it('opens Direct for a Direct-default group when no settlementView is in the URL', () => {
    setup({
      group: makeGroup({ defaultSettlementView: 'DIRECT' }),
      search: {},
    })

    render(<BalancesAndSettlements />)

    expect(screen.getByRole('radio', { name: /^Direct/ })).toBeChecked()
    expect(
      screen.getByTestId('settlement-settle-pay-alice-bob'),
    ).toBeInTheDocument()
    expect(
      screen.queryByTestId('settlement-settle-pay-carol-alice'),
    ).not.toBeInTheDocument()
    expect(
      screen.getByText(
        'Direct view shows who owes whom from shared expenses without combining transfers.',
      ),
    ).toBeInTheDocument()
  })

  it('lets an explicit settlementView=simplified override a Direct group default', () => {
    setup({
      group: makeGroup({ defaultSettlementView: 'DIRECT' }),
      search: { settlementView: 'simplified' },
    })

    render(<BalancesAndSettlements />)

    expect(screen.getByRole('radio', { name: /^Simplified/ })).toBeChecked()
    expect(
      screen.getByTestId('settlement-settle-pay-carol-alice'),
    ).toBeInTheDocument()
    expect(
      screen.queryByTestId('settlement-settle-pay-alice-bob'),
    ).not.toBeInTheDocument()
  })

  it('writes explicit settlementView on toggle and preserves other search params', async () => {
    setup({
      group: makeGroup({ defaultSettlementView: 'SIMPLIFIED' }),
      search: {
        currencyDisplay: 'original',
        view: 'visual',
        settlementMode: 'subgroups',
        settlementView: 'simplified',
      },
      subgroups: {
        enabled: true,
        subgroups: [
          { id: 'couple', name: 'Couple', participantIds: ['alice', 'bob'] },
        ],
      },
    })

    const { user } = render(<BalancesAndSettlements />)

    await user.click(screen.getByRole('radio', { name: /^Direct/ }))

    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/groups/$groupId/balances',
      params: { groupId: 'group-1' },
      replace: true,
      search: {
        currencyDisplay: 'original',
        view: 'visual',
        settlementMode: 'individual',
        settlementView: 'direct',
      },
    })
  })

  it('writes explicit simplified to override a Direct group default and keeps params', async () => {
    setup({
      group: makeGroup({ defaultSettlementView: 'DIRECT' }),
      search: {
        currencyDisplay: 'original',
        view: 'visual',
        settlementMode: 'subgroups',
      },
    })

    const { user } = render(<BalancesAndSettlements />)

    await user.click(screen.getByRole('radio', { name: /^Simplified/ }))

    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/groups/$groupId/balances',
      params: { groupId: 'group-1' },
      replace: true,
      search: {
        currencyDisplay: 'original',
        view: 'visual',
        settlementMode: 'subgroups',
        settlementView: 'simplified',
      },
    })
  })

  it('forces individual mode and hides subgroup controls when Direct is active', () => {
    setup({
      group: makeGroup({ defaultSettlementView: 'DIRECT' }),
      search: { view: 'visual', settlementMode: 'subgroups' },
      subgroups: {
        enabled: true,
        subgroups: [
          { id: 'couple', name: 'Couple', participantIds: ['alice', 'bob'] },
        ],
      },
      balances: makeBalances({
        settlement: {
          subgroup: {
            units: [
              {
                kind: 'subgroup',
                id: 'couple',
                name: 'Couple',
                memberIds: ['alice', 'bob'],
                total: 0,
              },
            ],
            legs: [],
            hasInternalBalances: true,
          },
          individual: {
            suggestedSettlements: [
              { from: 'carol', to: 'alice', amount: 1000 },
            ],
            policy: 'all-individual',
          },
        },
      }),
    })

    render(<BalancesAndSettlements />)

    expect(screen.getByRole('radio', { name: /^Direct/ })).toBeChecked()
    expect(screen.queryByText('Settle balances as')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('radio', { name: 'Individual' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByTestId('visual-subgroup-settlement'),
    ).not.toBeInTheDocument()
    expect(screen.getByTestId('settlement-balances')).toBeInTheDocument()
    expect(
      screen.getByTestId('settlement-settle-pay-alice-bob'),
    ).toBeInTheDocument()
    expect(
      screen.queryByTestId('settlement-settle-pay-carol-alice'),
    ).not.toBeInTheDocument()
  })

  it('retains a soft-removed participant who appears on a direct leg', () => {
    setup({
      group: makeGroup({
        defaultSettlementView: 'DIRECT',
        participants: [
          {
            id: 'alice',
            name: 'Alice',
            ledgerId: 'ledger-1',
            groupId: 'group-1',
            active: true,
            order: 0,
            account: null,
          },
        ],
      }),
      balances: makeBalances({
        balances: {},
        suggestedSettlements: [],
        directSettlements: [{ from: 'bob', to: 'alice', amount: 1000 }],
        participants: [
          { id: 'alice', name: 'Alice', removed: false },
          { id: 'bob', name: 'Bob', removed: true },
        ],
        settlement: {
          subgroup: { units: [], legs: [], hasInternalBalances: false },
          individual: { suggestedSettlements: [], policy: 'standard' },
        },
      }),
    })

    render(<BalancesAndSettlements />)

    expect(screen.getAllByText('Bob').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Removed').length).toBeGreaterThan(0)
    expect(
      screen.getByTestId('settlement-settle-pay-bob-alice'),
    ).toBeInTheDocument()
  })

  it('renders direct legs from an offline snapshot', () => {
    setup({
      group: makeGroup({ defaultSettlementView: 'DIRECT' }),
      offline: {
        balances: makeBalances(),
        dirtySince: null,
      },
    })

    render(<BalancesAndSettlements />)

    expect(screen.getByRole('radio', { name: /^Direct/ })).toBeChecked()
    expect(
      screen.getByTestId('settlement-settle-pay-alice-bob'),
    ).toBeInTheDocument()
    expect(
      screen.queryByTestId('settlement-settle-pay-carol-alice'),
    ).not.toBeInTheDocument()
  })
})
