import { Parser } from '@json2csv/plainjs'

import {
  formatAmountAsDecimal,
  getCategoryById,
  getCurrency,
  getCurrencyFromGroup,
  utcToWallTime,
} from '@spliit/domain'

import type { SharedSpendingRecord } from '../report/shared-spending'

/**
 * Neutralize spreadsheet formula-like text cells (the standard CSV injection
 * prefix policy) without touching numeric/date cells.
 */
const CSV_FORMULA_PREFIX = /^(?:\s*[=+\-@]|[\t\r])/

export function guardCsvFormulaText(value: string): string {
  return CSV_FORMULA_PREFIX.test(value) ? `'${value}` : value
}

function formatRecordAmount(
  amount: number,
  ledger: { currency: string; currencyCode: string | null },
): string {
  return formatAmountAsDecimal(
    amount,
    getCurrencyFromGroup({
      currency: ledger.currency,
      currencyCode: ledger.currencyCode,
    }),
  )
}

/**
 * Render shared spending as a clearly separated trailing CSV table. The main
 * legacy export table stays byte-compatible with `parseSpliitCsv` (which skips
 * rows whose first column is not a date), so re-importing the CSV cannot turn
 * shared expenses into duplicate group expenses or phantom participants.
 */
export function buildSharedExpensesCsvSection(
  records: ReadonlyArray<SharedSpendingRecord>,
): string {
  if (records.length === 0) return ''
  const fields = [
    { label: 'Shared Expense ID', value: 'sharedExpenseId' },
    { label: 'Expense ID', value: 'expenseId' },
    { label: 'Date', value: 'date' },
    { label: 'Description', value: 'title' },
    { label: 'Category', value: 'categoryName' },
    { label: 'Currency', value: 'currency' },
    { label: 'Amount', value: 'amount' },
    { label: 'Original amount', value: 'originalAmount' },
    { label: 'Original currency', value: 'originalCurrency' },
    { label: 'Conversion rate', value: 'conversionRate' },
    { label: 'Conversion source', value: 'conversionSource' },
    { label: 'Viewer Share', value: 'viewerShare' },
    { label: 'Viewer Paid', value: 'viewerPaid' },
  ]
  const rows = records.map((record) => {
    const expense = record.expense
    const ledger = {
      currency: record.ledger.currency,
      currencyCode: record.ledger.currencyCode ?? null,
    }
    const originalCurrency = expense.originalCurrency
      ? (getCurrency(expense.originalCurrency) ??
        getCurrencyFromGroup({
          currency: expense.originalCurrency,
          currencyCode: expense.originalCurrency,
        }))
      : null
    return {
      sharedExpenseId: guardCsvFormulaText(record.sharedExpenseId),
      expenseId: guardCsvFormulaText(record.expenseId),
      date: utcToWallTime(
        new Date(expense.expenseDate),
        expense.expenseTimeZone,
      ).dateIso,
      title: guardCsvFormulaText(expense.title),
      categoryName: guardCsvFormulaText(
        getCategoryById(expense.categoryId)?.name ?? expense.categoryId,
      ),
      currency: guardCsvFormulaText(ledger.currencyCode ?? ledger.currency),
      amount: formatRecordAmount(expense.amount, ledger),
      originalAmount:
        expense.originalAmount == null
          ? null
          : formatAmountAsDecimal(
              expense.originalAmount,
              originalCurrency ??
                getCurrencyFromGroup({
                  currency: ledger.currency,
                  currencyCode: ledger.currencyCode,
                }),
            ),
      originalCurrency: expense.originalCurrency
        ? guardCsvFormulaText(expense.originalCurrency)
        : null,
      conversionRate:
        expense.conversionRate == null
          ? null
          : expense.conversionRate.toString(),
      conversionSource: expense.conversionSource
        ? guardCsvFormulaText(expense.conversionSource)
        : null,
      viewerShare: formatRecordAmount(record.viewerShare, ledger),
      viewerPaid: formatRecordAmount(record.viewerPaid, ledger),
    }
  })
  return new Parser({ fields }).parse(rows)
}
