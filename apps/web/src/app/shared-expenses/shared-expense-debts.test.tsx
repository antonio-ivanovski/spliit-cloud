import { useForm } from 'react-hook-form'
import { describe, expect, it } from 'vitest'

import { render, screen } from '@/test/test-utils'
import {
  getCurrencyFromGroup,
  type ExpenseFormInputValues,
} from '@spliit/domain'

import {
  SharedExpenseDebtList,
  SharedExpenseDebtSummary,
} from './shared-expense-debts'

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
  it('derives the live summary from watched form values', () => {
    render(<SummaryHarness />)

    expect(screen.getByTestId('shared-expense-debts')).toBeInTheDocument()
    expect(screen.getByText('Sam owes you $30.00')).toBeInTheDocument()
  })
})
