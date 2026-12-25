import { describe, expect, it, vi } from 'vitest'

import { SimpleBalancesCard } from '@/app/groups/[groupId]/balances/simple-balances-card'
import {
  useCurrentGroup,
  useIsReadOnlyGroupViewer,
} from '@/app/groups/[groupId]/current-group-context'
import { render, screen, waitFor, within } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  invalidateBalances: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: vi.fn(),
  useCurrentGroupOrNull: vi.fn().mockReturnValue(null),
  useIsReadOnlyGroupViewer: vi.fn(),
}))

vi.mock('@/app/groups/[groupId]/expenses/expense-mutation-hooks', () => ({
  useCreateExpenseMutation: () => ({
    mutateAsync: mocks.mutateAsync,
    isPending: false,
  }),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      groups: { balances: { invalidate: mocks.invalidateBalances } },
    }),
  },
}))

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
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

const EUR = { code: 'EUR', symbol: '€', decimal_digits: 2, rounding: 0 }
const participants = [
  { id: 'alice', name: 'Alice' },
  { id: 'bob', name: 'Bob' },
]
const balances = {
  alice: { paid: 3000, paidFor: 0, total: 3000 },
  bob: { paid: 0, paidFor: 3000, total: -3000 },
}
const suggestedSettlements = [{ from: 'bob', to: 'alice', amount: 3000 }]

function setupCurrentGroup() {
  vi.mocked(useCurrentGroup).mockReturnValue({
    isLoading: false,
    groupId: 'group-1',
    group: {
      id: 'group-1',
      currencyCode: 'EUR',
      ledger: { currencyCode: 'EUR' },
      participants: [],
      archived: false,
    } as never,
    displayName: 'Group',
    currentLedgerParticipantId: null,
    currentMember: null,
    currentInvitation: null,
    linkInviteState: null,
  })
  vi.mocked(useIsReadOnlyGroupViewer).mockReturnValue(false)
}

describe('SimpleBalancesCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.invalidateBalances.mockResolvedValue(undefined)
    setupCurrentGroup()
  })

  it('renders plain net balances and direct settlement actions without charts', () => {
    render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="group"
        balances={balances}
        suggestedSettlements={suggestedSettlements}
        currencyBalances={[]}
        participants={participants}
        groupCurrency={EUR}
        groupId="group-1"
      />,
    )

    expect(screen.getByText('Net balances')).toBeInTheDocument()
    expect(screen.getAllByText('Alice').length).toBeGreaterThan(0)
    expect(screen.getByText('is owed €30.00')).toBeInTheDocument()
    expect(screen.getByText('owes €30.00')).toBeInTheDocument()
    expect(screen.getByText('Suggested payments')).toBeInTheDocument()
    const emphasizedLabels = Array.from(
      document.querySelectorAll('strong.font-semibold'),
    )
    expect(
      emphasizedLabels.some(
        (element) => element.parentElement?.textContent === 'Alice receives',
      ),
    ).toBe(false)
    expect(
      emphasizedLabels.some(
        (element) => element.parentElement?.textContent === 'Bob pays',
      ),
    ).toBe(true)
    expect(screen.queryByText(/<strong>/)).not.toBeInTheDocument()
    expect(
      screen.getByTestId('settlement-settle-pay-bob-alice'),
    ).toHaveTextContent('Settle')
    expect(
      screen.getByTestId('settlement-settle-pay-bob-alice'),
    ).toHaveAttribute('aria-label', 'Settle 1 payments by Bob, €30.00')
    expect(
      screen.queryByTestId('participant-segment-bar'),
    ).not.toBeInTheDocument()
  })

  it('splits payments from the balance overview and keeps visual detail local', () => {
    render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="group"
        balances={balances}
        suggestedSettlements={suggestedSettlements}
        currencyBalances={[]}
        participants={participants}
        groupCurrency={EUR}
        groupId="group-1"
        view="visual"
      />,
    )

    expect(
      screen.getByRole('heading', { name: 'Suggested payments' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Balances' }),
    ).toBeInTheDocument()
    expect(screen.getByTestId('settlement-balances')).toBeInTheDocument()
    expect(screen.getAllByTestId('participant-segment-bar')).toHaveLength(2)
  })

  it('can switch compact payments to receiver groups without duplicating legs', async () => {
    const { user } = render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="group"
        balances={balances}
        suggestedSettlements={suggestedSettlements}
        currencyBalances={[]}
        participants={participants}
        groupCurrency={EUR}
        groupId="group-1"
      />,
    )

    expect(screen.getByRole('radio', { name: 'To pay' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'To receive' })).not.toBeChecked()

    await user.click(screen.getByRole('radio', { name: 'To receive' }))

    expect(screen.getByRole('radio', { name: 'To receive' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'To pay' })).not.toBeChecked()
    expect(
      screen.getByTestId('settlement-settle-receive-bob-alice'),
    ).toHaveTextContent('Settle')
    expect(
      screen.getByTestId('settlement-settle-receive-bob-alice'),
    ).toHaveAttribute('aria-label', 'Settle 1 payments to Alice, €30.00')
  })

  it('preserves the native currency on original-currency settlement actions', () => {
    render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="original"
        balances={undefined}
        suggestedSettlements={undefined}
        currencyBalances={[
          {
            currencyCode: 'EUR',
            currency: EUR,
            balances,
            suggestedSettlements,
            directSettlements: [],
          },
        ]}
        participants={participants}
        groupCurrency={EUR}
        groupId="group-1"
      />,
    )

    expect(screen.getAllByText('EUR')).toHaveLength(2)
    expect(screen.getAllByTestId(/settlement-settle-/).length).toBeGreaterThan(
      0,
    )
  })

  it('renders loading skeletons without crashing when participantCount is 0', () => {
    expect(() =>
      render(
        <SimpleBalancesCard
          isLoading={true}
          participantCount={0}
          currencyDisplay="group"
          balances={undefined}
          suggestedSettlements={undefined}
          currencyBalances={[]}
          participants={[]}
          groupCurrency={undefined}
          groupId="group-1"
        />,
      ),
    ).not.toThrow()

    const skeletons = document.querySelectorAll('.animate-pulse')
    expect(skeletons.length).toBeGreaterThan(0)
  })

  it('uses the resolved participant name for an ungrouped pending invite', () => {
    const pendingId = 'lp-pending-invite'
    render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="group"
        settlementMode="subgroups"
        balances={{
          alice: { paid: 1000, paidFor: 0, total: 1000 },
          bob: { paid: 0, paidFor: 1000, total: -1000 },
          [pendingId]: { paid: 500, paidFor: 0, total: 500 },
        }}
        suggestedSettlements={[]}
        currencyBalances={[]}
        participants={[
          { id: 'alice', name: 'Alice' },
          { id: 'bob', name: 'Bob' },
          { id: pendingId, name: 'Alex from the trip' },
        ]}
        groupCurrency={EUR}
        groupId="group-1"
        subgroups={[
          { id: 'couple', name: 'Couple', memberIds: ['alice', 'bob'] },
        ]}
        subgroupSettlementPlan={{
          units: [
            {
              kind: 'subgroup',
              id: 'couple',
              name: 'Couple',
              memberIds: ['alice', 'bob'],
              total: 0,
            },
            {
              kind: 'participant',
              id: pendingId,
              name: pendingId,
              memberIds: [pendingId],
              total: 500,
            },
          ],
          legs: [],
          hasInternalBalances: true,
        }}
      />,
    )

    expect(screen.getAllByText('Alex from the trip').length).toBeGreaterThan(0)
    expect(screen.queryByText(pendingId)).not.toBeInTheDocument()
  })

  it('uses the group-wide individual plan when subgroups exist', () => {
    render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="group"
        balances={balances}
        suggestedSettlements={suggestedSettlements}
        currencyBalances={[]}
        participants={participants}
        groupCurrency={EUR}
        groupId="group-1"
        individualSettlementPolicy="all-individual"
        subgroups={[
          { id: 'couple', name: 'Couple', memberIds: ['alice', 'bob'] },
        ]}
      />,
    )

    expect(
      screen.getByText(
        'You are viewing the standard group-wide individual plan. It may include payments between subgroups.',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('renders direct chain legs instead of simplified legs', () => {
    render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="group"
        settlementView="direct"
        balances={{
          alice: { paid: 1000, paidFor: 0, total: 1000 },
          bob: { paid: 0, paidFor: 0, total: 0 },
          carol: { paid: 0, paidFor: 1000, total: -1000 },
        }}
        suggestedSettlements={[{ from: 'carol', to: 'alice', amount: 1000 }]}
        directSettlements={[
          { from: 'alice', to: 'bob', amount: 1000 },
          { from: 'bob', to: 'carol', amount: 1000 },
        ]}
        currencyBalances={[]}
        participants={[
          { id: 'alice', name: 'Alice' },
          { id: 'bob', name: 'Bob' },
          { id: 'carol', name: 'Carol' },
        ]}
        groupCurrency={EUR}
        groupId="group-1"
      />,
    )

    expect(
      screen.getByTestId('settlement-settle-pay-alice-bob'),
    ).toBeInTheDocument()
    expect(
      screen.getByTestId('settlement-settle-pay-bob-carol'),
    ).toBeInTheDocument()
    expect(
      screen.queryByTestId('settlement-settle-pay-carol-alice'),
    ).not.toBeInTheDocument()
    expect(screen.getByText('is owed €10.00')).toBeInTheDocument()
    expect(screen.getByText('owes €10.00')).toBeInTheDocument()
    expect(screen.queryByText('is owed €30.00')).not.toBeInTheDocument()
  })

  it('renders every zero-net participant in a direct cycle in both directions', async () => {
    const { user } = render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="group"
        settlementView="direct"
        balances={{}}
        suggestedSettlements={[]}
        directSettlements={[
          { from: 'alice', to: 'bob', amount: 1000 },
          { from: 'bob', to: 'carol', amount: 1000 },
          { from: 'carol', to: 'alice', amount: 1000 },
        ]}
        currencyBalances={[]}
        participants={[
          { id: 'alice', name: 'Alice' },
          { id: 'bob', name: 'Bob' },
          { id: 'carol', name: 'Carol' },
        ]}
        groupCurrency={EUR}
        groupId="group-1"
      />,
    )

    expect(screen.getByText('Suggested payments')).toBeInTheDocument()
    // Zero-net participants still on direct legs must not be called settled up,
    // and an otherwise empty overview card is hidden instead of rendering blank.
    expect(
      screen.queryByRole('heading', { name: 'Balances' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { name: 'Settled up' }),
    ).not.toBeInTheDocument()
    expect(screen.getByTestId('settle-group-pay-bob')).toBeInTheDocument()
    expect(
      screen.getByTestId('settlement-settle-pay-bob-carol'),
    ).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: 'To receive' }))

    expect(screen.getByTestId('settle-group-receive-bob')).toBeInTheDocument()
    expect(
      screen.getByTestId('settlement-settle-receive-alice-bob'),
    ).toBeInTheDocument()
    expect(screen.queryByTestId('simple-empty-state')).not.toBeInTheDocument()
  })

  it('does not mark original-currency direct cycle participants as settled up', () => {
    render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="original"
        settlementView="direct"
        balances={undefined}
        suggestedSettlements={undefined}
        currencyBalances={[
          {
            currencyCode: 'EUR',
            currency: EUR,
            balances: {},
            suggestedSettlements: [],
            directSettlements: [
              { from: 'alice', to: 'bob', amount: 1000 },
              { from: 'bob', to: 'carol', amount: 1000 },
              { from: 'carol', to: 'alice', amount: 1000 },
            ],
          },
        ]}
        participants={[
          { id: 'alice', name: 'Alice' },
          { id: 'bob', name: 'Bob' },
          { id: 'carol', name: 'Carol' },
        ]}
        groupCurrency={EUR}
        groupId="group-1"
      />,
    )

    expect(
      screen.queryByRole('heading', { name: 'Settled up' }),
    ).not.toBeInTheDocument()
    expect(
      screen.getByTestId('settlement-settle-pay-alice-bob'),
    ).toBeInTheDocument()
  })

  it('renders direct cycle participants in the visual settlement section', () => {
    render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="group"
        settlementView="direct"
        view="visual"
        balances={{}}
        suggestedSettlements={[]}
        directSettlements={[
          { from: 'alice', to: 'bob', amount: 1000 },
          { from: 'bob', to: 'carol', amount: 1000 },
          { from: 'carol', to: 'alice', amount: 1000 },
        ]}
        currencyBalances={[]}
        participants={[
          { id: 'alice', name: 'Alice' },
          { id: 'bob', name: 'Bob' },
          { id: 'carol', name: 'Carol' },
        ]}
        groupCurrency={EUR}
        groupId="group-1"
        subgroups={[
          { id: 'couple', name: 'Couple', memberIds: ['alice', 'bob'] },
        ]}
        settlementMode="subgroups"
        subgroupSettlementPlan={{
          units: [],
          legs: [],
          hasInternalBalances: true,
        }}
      />,
    )

    expect(screen.getByTestId('settlement-balances')).toBeInTheDocument()
    expect(screen.queryByTestId('visual-subgroup-settlement')).toBeNull()
    expect(screen.getByTestId('settle-group-pay-bob')).toBeInTheDocument()
    expect(screen.getByTestId('settle-group-receive-bob')).toBeInTheDocument()
    expect(
      screen.getByTestId('settlement-settle-pay-bob-carol'),
    ).toBeInTheDocument()
    expect(
      screen.getByTestId('settlement-settle-receive-alice-bob'),
    ).toBeInTheDocument()
  })

  it('shows a direct empty state instead of simplified data', () => {
    render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="group"
        settlementView="direct"
        balances={balances}
        suggestedSettlements={suggestedSettlements}
        directSettlements={[]}
        currencyBalances={[]}
        participants={participants}
        groupCurrency={EUR}
        groupId="group-1"
      />,
    )

    expect(screen.getByTestId('simple-empty-state')).toHaveTextContent(
      'No direct payments to show.',
    )
    expect(screen.queryByTestId(/settlement-settle-/)).not.toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { name: 'Balances' }),
    ).not.toBeInTheDocument()
  })

  it('uses per-currency direct legs and preserves the original currency in the settle modal', async () => {
    mocks.mutateAsync.mockResolvedValue({ expenseId: 'expense-1' })
    const USD = {
      code: 'USD',
      symbol: '$',
      decimal_digits: 2,
      rounding: 0,
    }
    const { user } = render(
      <SimpleBalancesCard
        isLoading={false}
        currencyDisplay="original"
        settlementView="direct"
        balances={undefined}
        suggestedSettlements={undefined}
        currencyBalances={[
          {
            currencyCode: 'USD',
            currency: USD,
            balances: {
              carol: { paid: 999, paidFor: 0, total: 999 },
              alice: { paid: 0, paidFor: 999, total: -999 },
            },
            suggestedSettlements: [{ from: 'carol', to: 'alice', amount: 999 }],
            directSettlements: [{ from: 'alice', to: 'bob', amount: 999 }],
          },
          {
            currencyCode: 'EUR',
            currency: EUR,
            balances,
            suggestedSettlements,
            directSettlements: [{ from: 'bob', to: 'carol', amount: 500 }],
          },
        ]}
        participants={[
          { id: 'alice', name: 'Alice' },
          { id: 'bob', name: 'Bob' },
          { id: 'carol', name: 'Carol' },
        ]}
        groupCurrency={EUR}
        groupId="group-1"
      />,
    )

    expect(
      screen.getByTestId('settlement-settle-pay-alice-bob'),
    ).toBeInTheDocument()
    expect(
      screen.getByTestId('settlement-settle-pay-bob-carol'),
    ).toBeInTheDocument()
    expect(
      screen.queryByTestId('settlement-settle-pay-carol-alice'),
    ).not.toBeInTheDocument()

    await user.click(screen.getByTestId('settlement-settle-pay-alice-bob'))

    const dialog = screen.getByRole('dialog')
    expect(dialog).toBeInTheDocument()
    expect(within(dialog).getAllByText('Alice').length).toBeGreaterThan(0)
    expect(within(dialog).getAllByText('Bob').length).toBeGreaterThan(0)
    expect(within(dialog).getAllByText('$9.99').length).toBeGreaterThan(0)

    await user.click(within(dialog).getByTestId('settlement-create'))

    await waitFor(() => {
      expect(mocks.mutateAsync).toHaveBeenCalledTimes(1)
    })
    expect(mocks.mutateAsync.mock.calls[0][0].expense.conversion).toEqual({
      type: 'exchange',
      currency: 'USD',
    })
  })
})
