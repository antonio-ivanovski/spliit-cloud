import { useForm } from 'react-hook-form'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HooksModule from '@/lib/hooks'
import { render, screen, waitFor } from '@/test/test-utils'
import {
  getCurrencyFromGroup,
  type ExpenseFormInputValues,
} from '@spliit/domain'

import type { SharedExpenseFxPreviewData } from './fx'
import {
  SharedExpenseDebtList,
  SharedExpenseDebtSummary,
} from './shared-expense-debts'

const mocks = vi.hoisted(() => ({
  previewFx: vi.fn(),
  friends: vi.fn(() => ({ data: undefined })),
  online: vi.fn(() => true),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    sharedExpenses: {
      previewFx: { useQuery: mocks.previewFx },
      friends: { useQuery: mocks.friends },
    },
  },
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: mocks.online,
}))

vi.mock('@/lib/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof HooksModule>()
  return { ...actual, useMediaQuery: () => true }
})

const usd = getCurrencyFromGroup({ currency: '$', currencyCode: 'USD' })
const participants = [
  { id: 'alex', name: 'Alex' },
  { id: 'sam', name: 'Sam' },
  { id: 'jo', name: 'Jo' },
]

describe('SharedExpenseDebtList', () => {
  it('uses you wording for the current participant and named pairs otherwise', () => {
    render(
      <SharedExpenseDebtList
        obligations={[
          { from: 'sam', to: 'alex', amount: 3000 },
          { from: 'alex', to: 'sam', amount: 1250 },
          { from: 'sam', to: 'jo', amount: 500 },
        ]}
        participants={participants}
        currentParticipantId="alex"
        currency={usd}
      />,
    )

    expect(screen.getByText('Sam owes you $30.00')).toBeInTheDocument()
    expect(screen.getByText('You owe Sam $12.50')).toBeInTheDocument()
    expect(screen.getByText('Sam owes Jo $5.00')).toBeInTheDocument()
  })

  it('renders nothing when there are no debts', () => {
    const { container } = render(
      <SharedExpenseDebtList
        obligations={[]}
        participants={participants}
        currentParticipantId="alex"
        currency={usd}
      />,
    )

    expect(container).toBeEmptyDOMElement()
  })
})

function SummaryHarness() {
  const form = useForm<ExpenseFormInputValues>({
    defaultValues: {
      amount: 60,
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: 'alex', shares: 60 }],
      paidFor: [
        { participant: 'alex', shares: 1 },
        { participant: 'sam', shares: 1 },
      ],
    },
  })
  return (
    <SharedExpenseDebtSummary
      form={form}
      currency={usd}
      participants={participants.slice(0, 2)}
      expenseId="shared-1"
      currentParticipantId="alex"
    />
  )
}

describe('SharedExpenseDebtSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.online.mockReturnValue(true)
    mocks.friends.mockReturnValue({ data: undefined })
  })

  it('derives the live summary from watched form values', () => {
    render(<SummaryHarness />)

    expect(screen.getByTestId('shared-expense-debts')).toBeInTheDocument()
    expect(screen.getByText('Sam owes you $30.00')).toBeInTheDocument()
  })

  it('shows reversed live obligations for a negative refund total', () => {
    function RefundHarness() {
      const form = useForm<ExpenseFormInputValues>({
        defaultValues: {
          amount: -60,
          splitMode: 'EVENLY',
          paidBySplitMode: 'BY_AMOUNT',
          paidByList: [{ participant: 'alex', shares: -60 }],
          paidFor: [
            { participant: 'alex', shares: 1 },
            { participant: 'sam', shares: 1 },
          ],
        },
      })
      return (
        <SharedExpenseDebtSummary
          form={form}
          currency={usd}
          participants={participants.slice(0, 2)}
          expenseId="shared-refund"
          currentParticipantId="alex"
        />
      )
    }
    render(<RefundHarness />)

    expect(screen.getByTestId('shared-expense-debts')).toBeInTheDocument()
    expect(screen.getByText('You owe Sam $30.00')).toBeInTheDocument()
  })

  function FxSummaryHarness({
    sharedExpenseId = 'shared-1',
    originalCurrency = 'USD',
  }: {
    sharedExpenseId?: string
    originalCurrency?: string
  }) {
    const form = useForm<ExpenseFormInputValues>({
      defaultValues: {
        amount: 60,
        expenseDay: '2026-01-15',
        expenseTime: '12:00',
        expenseTimeZone: 'UTC',
        originalCurrency,
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: 'alex', shares: 60 }],
        paidFor: [
          { participant: 'alex', shares: 1 },
          { participant: 'sam', shares: 1 },
        ],
      },
    })
    return (
      <SharedExpenseDebtSummary
        form={form}
        currency={usd}
        participants={participants.slice(0, 2)}
        expenseId="shared-1"
        currentParticipantId="alex"
        sharedExpenseId={sharedExpenseId}
      />
    )
  }

  function previewQueryResult(data?: SharedExpenseFxPreviewData) {
    return data
      ? {
          data,
          isPending: false,
          isFetching: false,
          isError: false,
          error: null,
          refetch: vi.fn(),
        }
      : {
          data: undefined,
          isPending: true,
          isFetching: false,
          isError: false,
          error: null,
          refetch: vi.fn(),
        }
  }

  it('hides the duplicate plain debt list when a converted preview is active', async () => {
    const eur = { currency: '€', currencyCode: 'EUR' }
    const snapshot = {
      from: { currency: '$', currencyCode: 'USD' },
      to: eur,
      rate: 0.92,
      source: 'EXCHANGE' as const,
      lookupDate: '2026-01-15',
      asOfDate: '2026-01-15',
    }
    mocks.previewFx.mockImplementation(
      (_input: unknown, options?: { enabled?: boolean }) =>
        options?.enabled
          ? previewQueryResult({
              lookupDate: '2026-01-15',
              originalCurrency: {
                currency: '$',
                currencyCode: 'USD',
              },
              legs: [
                {
                  from: 'sam',
                  to: 'alex',
                  amount: 3000,
                  convertedAmount: 2760,
                  destination: eur,
                  snapshot,
                },
              ],
              snapshots: [snapshot],
            })
          : previewQueryResult(),
    )
    render(<FxSummaryHarness />)

    expect(await screen.findByText('€27.60')).toBeInTheDocument()
    expect(screen.getByText('Sam owes you $30.00')).toBeInTheDocument()
    await waitFor(() => {
      expect(
        screen.queryByTestId('shared-expense-debts'),
      ).not.toBeInTheDocument()
    })
    expect(screen.getAllByText('Sam owes you $30.00')).toHaveLength(1)
  })

  it('keeps only the plain debt summary in the entered currency for identity-only previews', async () => {
    const eurCurrency = { currency: '€', currencyCode: 'EUR' }
    mocks.previewFx.mockImplementation(
      (_input: unknown, options?: { enabled?: boolean }) =>
        options?.enabled
          ? previewQueryResult({
              lookupDate: '2026-01-15',
              originalCurrency: eurCurrency,
              legs: [
                {
                  from: 'sam',
                  to: 'alex',
                  amount: 3000,
                  convertedAmount: 3000,
                  destination: eurCurrency,
                  snapshot: null,
                },
              ],
              snapshots: [],
            })
          : previewQueryResult(),
    )
    render(<FxSummaryHarness originalCurrency="EUR" />)

    expect(
      await screen.findByTestId('shared-expense-debts'),
    ).toBeInTheDocument()
    expect(screen.getAllByText('Sam owes you €30.00')).toHaveLength(1)
    expect(screen.queryByText('Sam owes you $30.00')).not.toBeInTheDocument()
    expect(
      screen.queryByTestId('shared-expense-fx-preview'),
    ).not.toBeInTheDocument()
  })
})
