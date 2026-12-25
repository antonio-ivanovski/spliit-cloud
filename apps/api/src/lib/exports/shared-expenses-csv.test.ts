import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'

import { parseSpliitCsv } from '@spliit/domain/import'

import type { SharedSpendingRecord } from '../report/shared-spending'
import {
  buildSharedExpensesCsvSection,
  guardCsvFormulaText,
} from './shared-expenses-csv'

function sharedRecord(
  overrides: Partial<SharedSpendingRecord> = {},
): SharedSpendingRecord {
  const createdAt = new Date('2026-08-08T12:00:00.000Z')
  return {
    groupId: 'grp-1',
    sharedExpenseId: 'shared-1',
    expenseId: 'exp-shared-1',
    expense: {
      id: 'exp-shared-1',
      ledgerId: 'ledger-shared',
      title: 'Shared dinner',
      amount: 2400,
      createdAt,
      expenseDate: createdAt,
      expenseTimeZone: 'UTC',
      categoryId: 'dining-out',
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      originalAmount: null,
      originalCurrency: null,
      conversionRate: null,
      conversionSource: null,
      paidByList: [{ ledgerParticipantId: 'sp-a', shares: 2400 }],
      paidFor: [
        { ledgerParticipantId: 'sp-a', shares: 1 },
        { ledgerParticipantId: 'sp-b', shares: 1 },
      ],
      items: [],
      itemizedRemainder: null,
    },
    ledger: { currency: '€', currencyCode: 'EUR' },
    participants: [],
    viewerAccountId: 'acct-me',
    viewerSharedParticipantId: 'sp-a',
    viewerShare: 1200,
    viewerPaid: 2400,
    activeParticipantAccountIds: ['acct-me', 'acct-peer'],
    ...overrides,
  }
}

describe('buildSharedExpensesCsvSection', () => {
  it('emits original shared ids, amount/currency, and viewer share in a separate table', () => {
    const csv = buildSharedExpensesCsvSection([sharedRecord()])

    expect(csv).toContain('Shared Expense ID')
    expect(csv).toContain('Shared dinner')
    expect(csv).toContain('"shared-1"')
    expect(csv).toContain('"exp-shared-1"')
    expect(csv).toContain('"EUR"')
    expect(csv).toContain('"24.00"')
    expect(csv).toContain('"12.00"')
    expect(csv).toContain('"Viewer Share"')
  })

  it('keeps refund amounts signed and guards formula-like text cells', () => {
    const refund = sharedRecord({
      ledger: { currency: '@SUM', currencyCode: null },
      viewerShare: -1200,
      viewerPaid: -2400,
    })
    refund.expense = {
      ...refund.expense,
      title: '=HYPERLINK("http://example.test","click")',
      categoryId: '+cmd',
      amount: -2400,
      paidByList: [{ ledgerParticipantId: 'sp-a', shares: -2400 }],
    }
    const csv = buildSharedExpensesCsvSection([refund])

    expect(csv).toContain('"-24.00"')
    expect(csv).toContain('"-12.00"')
    expect(csv).toContain(`"'=HYPERLINK(""http://example.test"",""click"")"`)
    expect(csv).toContain(`"'+cmd"`)
    expect(csv).toContain(`"'@SUM"`)
    expect(csv).not.toContain('"=HYPERLINK')
  })

  it('guards formula-triggering text without altering ordinary text', () => {
    expect(guardCsvFormulaText('=1+1')).toBe("'=1+1")
    expect(guardCsvFormulaText('  +cmd')).toBe("'  +cmd")
    expect(guardCsvFormulaText('\t@cmd')).toBe("'\t@cmd")
    expect(guardCsvFormulaText('Dinner')).toBe('Dinner')
    expect(guardCsvFormulaText('24.00')).toBe('24.00')
  })

  it('keeps the shared section safely ignored by the legacy Spliit CSV importer', async () => {
    const legacy = [
      '"Date","Description","Category","Currency","Cost","Original cost","Original currency","Conversion rate","Conversion source","Is Settlement","Split mode","Alice","Bob"',
      '"2026-08-01","Native dinner","Dining Out","USD","10.00",,,,,"No","Evenly",5.00,-5.00',
    ].join('\n')
    const csv = `${legacy}\n\n${buildSharedExpensesCsvSection([sharedRecord()])}`
    const parsed = await Effect.runPromise(parseSpliitCsv(csv))

    expect(
      parsed.participants.map((participant) => participant.sourceName),
    ).toEqual(['Alice', 'Bob'])
    expect(parsed.expenses).toHaveLength(1)
    expect(parsed.expenses[0]?.title).toBe('Native dinner')
    expect(
      parsed.expenses.some((expense) => expense.title === 'Shared dinner'),
    ).toBe(false)
  })

  it('renders nothing when there are no shared expenses', () => {
    expect(buildSharedExpensesCsvSection([])).toBe('')
  })
})
