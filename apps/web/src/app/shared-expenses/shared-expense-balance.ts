import type { BalanceExpense } from '@spliit/domain'
import {
  amountAsMinorUnits,
  computePaidForFromItems,
  lineAmountMinorFromMajor,
  quantityToStored,
  serializePaidBy,
  serializePaidFor,
  type Currency,
  type ExpenseApiItem,
  type ExpenseFormInputValues,
} from '@spliit/domain'

type SharedDebtFormValues = Pick<
  ExpenseFormInputValues,
  | 'amount'
  | 'splitMode'
  | 'paidBySplitMode'
  | 'paidByList'
  | 'paidFor'
  | 'items'
  | 'itemizedRemainder'
>

type SerializedFormRow = { participant: string; shares: number }

function toBalanceSide(
  rows: SerializedFormRow[],
): BalanceExpense['paidByList'] {
  return rows.map((row) => ({
    participant: { id: row.participant },
    shares: row.shares,
  }))
}

/**
 * Build the same ledger-currency `BalanceExpense` shape the server persists,
 * directly from live form values. Used for the pre-save direct-debt summary and
 * covered by tests; shared entries are always in ledger currency.
 */
export function buildSharedExpenseBalanceExpense(args: {
  values: SharedDebtFormValues
  currency: Currency
  participantIds: string[]
  /**
   * Canonical Expense id. Its hash seeds itemized remainder cent allocation so
   * the live preview matches the persisted expense rows.
   */
  expenseId: string
}): BalanceExpense {
  const { values, currency, participantIds, expenseId } = args
  const amountMinor = amountAsMinorUnits(Number(values.amount) || 0, currency)

  const paidByList = serializePaidBy({
    paidBySplitMode: values.paidBySplitMode,
    paidByList: values.paidByList,
    amount: amountMinor,
    inputCurrency: currency,
  }).map((row) => ({ participant: row.participant, shares: row.shares }))

  let paidForList = serializePaidFor({
    splitMode: values.splitMode,
    amount: amountMinor,
    currency,
    paidFor: values.paidFor,
  }).map((row) => ({ participant: row.participant, shares: row.shares }))

  const apiItems: ExpenseApiItem[] = (values.items ?? []).map((item) => {
    const quantityMajor = Number(item.quantity) || 0
    const quantity = quantityToStored(quantityMajor)
    const unitPrice = amountAsMinorUnits(Number(item.unitPrice) || 0, currency)
    const amount = lineAmountMinorFromMajor(unitPrice, quantityMajor)
    const paidFor = serializePaidFor({
      splitMode: item.splitMode,
      amount,
      currency,
      paidFor: item.paidFor,
    }).map((row) => ({ participant: row.participant, shares: row.shares }))
    return {
      id: item.id,
      title: item.title,
      unitPrice,
      quantity,
      amount,
      paidFor,
      splitMode: item.splitMode,
    }
  })

  const remainderApi =
    values.splitMode === 'ITEMIZED' && values.itemizedRemainder
      ? values.itemizedRemainder.allocationMode === 'PROPORTIONAL'
        ? {
            allocationMode: 'PROPORTIONAL' as const,
            splitMode: 'EVENLY' as const,
            paidFor: [],
          }
        : {
            allocationMode: 'CUSTOM' as const,
            splitMode: values.itemizedRemainder.splitMode,
            paidFor: serializePaidFor({
              splitMode: values.itemizedRemainder.splitMode,
              amount: 0,
              currency,
              paidFor: values.itemizedRemainder.paidFor,
            }).map((row) => ({
              participant: row.participant,
              shares: row.shares,
            })),
          }
      : undefined

  if (values.splitMode === 'ITEMIZED' && apiItems.length > 0) {
    try {
      const computed = computePaidForFromItems(
        apiItems,
        participantIds,
        amountMinor,
        remainderApi,
        expenseId,
      )
      paidForList = computed.paidFor
    } catch {
      // Incomplete or over-allocated itemized input keeps the plain serialized
      // rows; the form already surfaces the validation error.
    }
  }

  return {
    id: expenseId,
    amount: amountMinor,
    splitMode: values.splitMode,
    paidBySplitMode: values.paidBySplitMode,
    paidByList: toBalanceSide(paidByList),
    paidFor: toBalanceSide(paidForList),
    items: apiItems.map((item) => ({
      amount: item.amount,
      splitMode: item.splitMode,
      paidFor: item.paidFor,
    })),
    itemizedRemainder: remainderApi
      ? {
          splitMode: remainderApi.splitMode,
          allocationMode: remainderApi.allocationMode,
          paidFor: remainderApi.paidFor,
        }
      : null,
    originalAmount: null,
    originalCurrency: null,
    conversionRate: null,
    conversionSource: null,
  }
}
