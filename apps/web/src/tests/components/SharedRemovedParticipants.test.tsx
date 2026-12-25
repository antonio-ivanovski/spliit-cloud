import { useForm, useWatch } from 'react-hook-form'
import { describe, expect, it, vi } from 'vitest'

import type { GroupShape } from '@/app/groups/[groupId]/expenses/expense-form/default-values'
import { ItemParticipantsModal } from '@/app/groups/[groupId]/expenses/expense-form/item-participants-modal'
import { PaidForCard } from '@/app/groups/[groupId]/expenses/expense-form/paid-for-card'
import type { ShareInputRefs } from '@/app/groups/[groupId]/expenses/expense-form/share-row-input'
import { Form } from '@/components/ui/form'
import { render, screen, waitFor } from '@/test/test-utils'
import type {
  Currency,
  ExpenseFormInputValues,
  ExpenseFormItemValues,
} from '@spliit/domain'

const EUR: Currency = {
  code: 'EUR',
  symbol: '€',
  rounding: 0,
  decimal_digits: 2,
}

const group = {
  id: 'group-1',
  currencyCode: 'EUR',
  participants: [
    { id: 'alice-id', name: 'Alice', removed: false, canAssign: true },
    { id: 'bob-id', name: 'Bob', removed: false, canAssign: true },
    {
      id: 'removed-id',
      name: 'Former member',
      removed: true,
      canAssign: false,
    },
  ],
} as unknown as GroupShape

function baseDefaults(
  overrides?: Partial<ExpenseFormInputValues>,
): ExpenseFormInputValues {
  return {
    title: 'Dinner',
    expenseDay: '2026-01-01',
    expenseTime: '12:00',
    expenseTimeZone: 'UTC',
    amount: 30,
    originalCurrency: 'EUR',
    conversionRate: undefined,
    conversionType: undefined,
    category: 'general',
    paidBySplitMode: 'BY_AMOUNT',
    paidByList: [{ participant: 'alice-id', shares: 30 }],
    isMultiPayer: false,
    paidFor: [{ participant: 'alice-id', shares: 1 }],
    splitMode: 'EVENLY',
    documents: [],
    notes: '',
    recurrenceRule: 'NONE',
    items: [],
    itemizedRemainder: {
      allocationMode: 'CUSTOM',
      splitMode: 'EVENLY',
      paidFor: [{ participant: 'alice-id', shares: 1 }],
    },
    ...overrides,
  }
}

function PaidForHarness() {
  const form = useForm<ExpenseFormInputValues>({
    defaultValues: baseDefaults(),
  })
  const paidFor = useWatch({ control: form.control, name: 'paidFor' })
  const inputRefs = { current: new Map() } as ShareInputRefs
  return (
    <Form {...form}>
      <PaidForCard
        form={form}
        group={group}
        groupCurrency={EUR}
        payerCurrency={EUR}
        readOnly={false}
        sExpense="Expense"
        setManuallyEditedParticipants={() => {}}
        presets={[]}
        isCreate
        inputRefs={inputRefs}
      />
      <div data-testid="probe-paid-for">
        {JSON.stringify(paidFor.map((row) => row.participant))}
      </div>
    </Form>
  )
}

describe('shared expense removed participants', () => {
  it('shows and disables removed participants and excludes them from bulk split changes', async () => {
    const { user } = render(<PaidForHarness />)

    expect(screen.getByText('(removed)')).toBeInTheDocument()
    expect(
      document.querySelector('[data-id^="removed-id"] button'),
    ).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByTestId('probe-paid-for')).toHaveTextContent(
      JSON.stringify(['alice-id', 'bob-id']),
    )
    expect(screen.getByTestId('probe-paid-for')).not.toHaveTextContent(
      'removed-id',
    )

    await user.click(screen.getByRole('button', { name: 'Reset' }))
    expect(screen.getByTestId('probe-paid-for')).not.toHaveTextContent(
      'removed-id',
    )

    await user.click(screen.getByRole('radio', { name: /by amount/i }))
    expect(screen.getByTestId('probe-paid-for')).not.toHaveTextContent(
      'removed-id',
    )
  })

  it('does not add removed participants to a new itemized item split', async () => {
    const onSaveItem = vi.fn()
    const item: ExpenseFormItemValues = {
      id: 'item-1',
      title: 'Pizza',
      unitPrice: 10,
      quantity: 1,
      splitMode: 'EVENLY',
      paidFor: [],
    }
    function ModalHarness() {
      const form = useForm<ExpenseFormInputValues>({
        defaultValues: baseDefaults({ splitMode: 'ITEMIZED', items: [item] }),
      })
      return (
        <ItemParticipantsModal
          open
          onOpenChange={() => {}}
          form={form}
          itemIndex={0}
          group={group}
          groupCurrency={EUR}
          item={item}
          onSaveItem={onSaveItem}
          presets={[]}
        />
      )
    }
    const { user } = render(<ModalHarness />)

    expect(screen.getAllByText('(removed)').length).toBeGreaterThan(0)
    expect(
      document.querySelector('[data-id^="removed-id"] button'),
    ).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSaveItem).toHaveBeenCalledTimes(1))
    expect(onSaveItem.mock.calls[0][0].paidFor).toEqual([
      { participant: 'alice-id', shares: 1 },
      { participant: 'bob-id', shares: 1 },
    ])
  })
})
