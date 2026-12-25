import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  useQuery: vi.fn(),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    sharedExpenses: {
      settlementAwareness: {
        useQuery: mocks.useQuery,
      },
    },
  },
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...props
  }: {
    to: string
    params?: { groupId?: string }
    children: ReactNode
    [key: string]: unknown
  }) => {
    const href = params?.groupId ? to.replace('$groupId', params.groupId) : to
    return (
      <a href={href} {...props}>
        {children}
      </a>
    )
  },
}))

import {
  SharedExpenseSettlementAwareness,
  type SharedExpenseSettlementAwarenessData,
} from './shared-expense-settlement-awareness'

function queryResult(data: SharedExpenseSettlementAwarenessData | undefined) {
  return { data, isLoading: false, error: null }
}

const basePair: SharedExpenseSettlementAwarenessData['pairs'][number] = {
  participantId: 'sp-bob',
  accountId: 'acct-bob',
  name: 'Bob',
  image: null,
  pending: false,
  obligations: { youOwe: 0, peerOwesYou: 1500 },
  friendLedger: {
    groupId: 'grp-ab',
    pending: false,
    currency: '$',
    currencyCode: 'USD',
    net: 0,
    projectionComplete: true,
    projectionIssue: null,
    settled: true,
  },
}

beforeEach(() => {
  mocks.useQuery.mockReset()
})

describe('SharedExpenseSettlementAwareness', () => {
  it('renders settled whole-ledger awareness, caller obligations, scope note and a direct ledger link', () => {
    mocks.useQuery.mockReturnValue(
      queryResult({
        sharedExpenseId: 'shared-1',
        currency: '$',
        currencyCode: 'USD',
        pairs: [basePair],
      }),
    )

    render(<SharedExpenseSettlementAwareness sharedExpenseId="shared-1" />)

    expect(mocks.useQuery).toHaveBeenCalledWith(
      { sharedExpenseId: 'shared-1' },
      expect.objectContaining({ retry: false }),
    )
    expect(
      screen.getByTestId('shared-expense-settlement-awareness'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Bob owes you $15.00 on this expense.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Settled up with Bob in your friend ledger.'),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Open friend ledger with Bob' }),
    ).toHaveAttribute('href', '/groups/grp-ab/balances')
    expect(
      screen.getByText(/reflects each whole friend ledger/i),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        /doesn't mark this individual expense as paid or settled/i,
      ),
    ).toBeInTheDocument()
  })

  it('shows unsettled mixed-currency net, unknown conversion status, unavailable and pending pairs without false settled claims', () => {
    mocks.useQuery.mockReturnValue(
      queryResult({
        sharedExpenseId: 'shared-1',
        currency: '$',
        currencyCode: 'USD',
        pairs: [
          basePair,
          {
            participantId: 'sp-cara',
            accountId: 'acct-cara',
            name: 'Cara',
            image: null,
            pending: false,
            obligations: { youOwe: 1000, peerOwesYou: 0 },
            friendLedger: {
              groupId: 'grp-ac',
              pending: false,
              currency: '€',
              currencyCode: 'EUR',
              net: -500,
              projectionComplete: true,
              projectionIssue: null,
              settled: false,
            },
          },
          {
            participantId: 'sp-dan',
            accountId: 'acct-dan',
            name: 'Dan',
            image: null,
            pending: false,
            obligations: { youOwe: 0, peerOwesYou: 1000 },
            friendLedger: {
              groupId: 'grp-ad',
              pending: false,
              currency: '€',
              currencyCode: 'EUR',
              net: 0,
              projectionComplete: false,
              projectionIssue: 'MISSING_FX_SNAPSHOT',
              settled: null,
            },
          },
          {
            participantId: 'sp-eve',
            accountId: null,
            name: 'Eve',
            image: null,
            pending: true,
            obligations: { youOwe: 0, peerOwesYou: 500 },
            friendLedger: null,
          },
          {
            participantId: 'sp-fay',
            accountId: null,
            name: 'Fay',
            image: null,
            pending: true,
            obligations: { youOwe: 0, peerOwesYou: 500 },
            friendLedger: {
              groupId: 'grp-af',
              pending: true,
              currency: '$',
              currencyCode: 'USD',
              net: 500,
              projectionComplete: true,
              projectionIssue: null,
              settled: false,
            },
          },
        ],
      }),
    )

    render(<SharedExpenseSettlementAwareness sharedExpenseId="shared-1" />)

    expect(screen.getAllByText('Pending invite')).toHaveLength(2)
    expect(
      screen.getByText('You owe Cara $10.00 on this expense.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Across your friend ledger, you owe Cara €5.00.'),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Open friend ledger with Cara' }),
    ).toHaveAttribute('href', '/groups/grp-ac/balances')

    const dan = screen.getByTestId('shared-expense-settlement-pair-sp-dan')
    expect(dan.textContent).toContain(
      "Settlement status with Dan can't be confirmed yet.",
    )
    expect(dan.textContent).toContain(
      "This expense couldn't be converted into the friend ledger's currency",
    )
    expect(dan.textContent).not.toContain('Settled up with Dan')

    const eve = screen.getByTestId('shared-expense-settlement-pair-sp-eve')
    expect(eve.textContent).toContain(
      'No friend ledger is available to check settlement with Eve.',
    )
    expect(
      screen.queryByTestId('shared-expense-settlement-ledger-sp-eve'),
    ).not.toBeInTheDocument()

    expect(
      screen.getByRole('link', {
        name: 'Open pending friend ledger with Fay',
      }),
    ).toHaveAttribute('href', '/groups/grp-af/balances')
    expect(
      screen.getByTestId('shared-expense-settlement-pair-sp-fay').textContent,
    ).toContain('Across your friend ledger, Fay owes you $5.00.')
    expect(
      screen.getByTestId('shared-expense-settlement-pair-sp-fay').textContent,
    ).toContain('This is a pending friend ledger for the invite.')
  })

  it('renders nothing while data is unavailable or has no caller pairs', () => {
    mocks.useQuery.mockReturnValue(queryResult(undefined))

    const { container, rerender } = render(
      <SharedExpenseSettlementAwareness sharedExpenseId="shared-1" />,
    )
    expect(container).toBeEmptyDOMElement()

    mocks.useQuery.mockReturnValue(
      queryResult({
        sharedExpenseId: 'shared-1',
        currency: '$',
        currencyCode: 'USD',
        pairs: [],
      }),
    )
    rerender(<SharedExpenseSettlementAwareness sharedExpenseId="shared-1" />)
    expect(container).toBeEmptyDOMElement()
  })

  it('hides cached settlement data when the query errors', () => {
    mocks.useQuery.mockReturnValue({
      data: {
        sharedExpenseId: 'shared-1',
        currency: '$',
        currencyCode: 'USD',
        pairs: [basePair],
      },
      isLoading: false,
      isError: true,
      error: { data: { code: 'FORBIDDEN' } },
    })

    const { container } = render(
      <SharedExpenseSettlementAwareness sharedExpenseId="shared-1" />,
    )
    expect(container).toBeEmptyDOMElement()
  })
})
