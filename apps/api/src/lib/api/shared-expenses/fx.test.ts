import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { BalanceExpense } from '@spliit/domain'

import { clearCurrencyRateCache } from '../../currency-rates'
import type { FiatFetchImpl } from '../../fiat-rates'
import type { BalanceExpenseRow } from '../selects/balance-expense'
import {
  convertSharedExpenseObligationAmount,
  getExpenseObligationsInOriginalCurrency,
  getSharedExpenseObligationsInOriginalCurrency,
  parseSharedExpenseFxSnapshots,
  previewSharedExpenseFx,
  resolveSharedExpenseFxSnapshots,
  serializeSharedExpenseFxSnapshots,
  tryConvertSharedExpenseObligationAmount,
  type SharedExpenseCurrency,
  type SharedExpenseFxSnapshot,
} from './fx'

const usd: SharedExpenseCurrency = { currency: '$', currencyCode: 'USD' }
const eur: SharedExpenseCurrency = { currency: '€', currencyCode: 'EUR' }
const jpy: SharedExpenseCurrency = { currency: '¥', currencyCode: 'JPY' }

function fiatFetch(
  handler: (args: {
    date: string
    base: string
    quotes: string[]
  }) =>
    | { rates: Record<string, number>; date?: string }
    | Promise<{ rates: Record<string, number>; date?: string }>,
): FiatFetchImpl {
  const impl = async (date: string, base: string, quotes?: string[]) => {
    const result = await handler({ date, base, quotes: quotes ?? [] })
    return {
      base,
      date: result.date ?? date,
      rates: result.rates,
    }
  }
  return impl as unknown as FiatFetchImpl
}

function balanceExpense(
  overrides: Partial<BalanceExpense> = {},
): BalanceExpense {
  return {
    id: 'exp-1',
    amount: 300,
    splitMode: 'EVENLY',
    paidBySplitMode: 'BY_AMOUNT',
    paidByList: [{ participant: { id: 'p-a' }, shares: 300 }],
    paidFor: [
      { participant: { id: 'p-a' }, shares: 1 },
      { participant: { id: 'p-b' }, shares: 1 },
    ],
    originalAmount: null,
    originalCurrency: null,
    conversionRate: null,
    conversionSource: null,
    items: [],
    itemizedRemainder: null,
    ...overrides,
  }
}

function storedExpenseRow(
  overrides: Partial<BalanceExpense> = {},
): BalanceExpenseRow {
  const expense = balanceExpense(overrides)
  return {
    id: expense.id ?? 'exp-1',
    ledgerId: 'ledger-shared',
    amount: expense.amount,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    expenseDate: new Date('2026-01-15T00:00:00.000Z'),
    expenseTimeZone: 'UTC',
    categoryId: 'general',
    splitMode: expense.splitMode,
    paidBySplitMode: expense.paidBySplitMode,
    originalAmount: expense.originalAmount ?? null,
    originalCurrency: expense.originalCurrency ?? null,
    conversionRate:
      expense.conversionRate != null ? Number(expense.conversionRate) : null,
    conversionSource: expense.conversionSource ?? null,
    paidByList: expense.paidByList.map((share) => ({
      ledgerParticipantId: share.participant.id,
      shares: share.shares,
    })),
    paidFor: expense.paidFor.map((share) => ({
      ledgerParticipantId: share.participant.id,
      shares: share.shares,
    })),
    items: [],
    itemizedRemainder: null,
  }
}

const eurSnapshot: SharedExpenseFxSnapshot = {
  from: usd,
  to: eur,
  rate: 0.9,
  source: 'EXCHANGE',
  lookupDate: '2026-01-15',
  asOfDate: '2026-01-15',
}

describe('mixed-currency shared expense FX', () => {
  beforeEach(() => {
    clearCurrencyRateCache()
  })

  it('resolves one frozen snapshot per non-identity destination with provider date and provenance', async () => {
    const fetchImpl = vi.fn(
      fiatFetch(() => ({
        rates: { EUR: 0.9, JPY: 150 },
        date: '2026-01-14',
      })),
    )
    const result = await resolveSharedExpenseFxSnapshots({
      expenseDate: new Date('2026-01-15T12:00:00.000Z'),
      originalCurrency: usd,
      destinations: [usd, eur, jpy, eur],
      fx: { fetchImpl: fetchImpl as unknown as FiatFetchImpl },
    })

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledWith(
      '2026-01-15',
      'USD',
      expect.arrayContaining(['EUR', 'JPY']),
    )
    expect(result.lookupDate).toBe('2026-01-15')
    expect(result.destinations.map((entry) => entry.destination)).toEqual([
      usd,
      eur,
      jpy,
    ])
    expect(result.destinations[0]?.snapshot).toBeNull()
    expect(result.snapshots).toHaveLength(2)
    expect(result.snapshots).toEqual([
      expect.objectContaining({
        from: usd,
        to: eur,
        rate: 0.9,
        source: 'EXCHANGE',
        lookupDate: '2026-01-15',
        asOfDate: '2026-01-14',
        providerSources: [
          { provider: 'frankfurter', base: 'USD', target: 'EUR' },
        ],
      }),
      expect.objectContaining({
        from: usd,
        to: jpy,
        rate: 150,
        source: 'EXCHANGE',
        lookupDate: '2026-01-15',
        asOfDate: '2026-01-14',
      }),
    ])
  })

  it('clamps future expense dates to today for snapshot lookup and date', async () => {
    const today = new Date()
    const todayIso = today.toISOString().slice(0, 10)
    const future = new Date(today)
    future.setUTCDate(future.getUTCDate() + 10)
    const fetchImpl = vi.fn(
      fiatFetch(({ quotes }) => ({
        rates: Object.fromEntries(quotes.map((quote) => [quote, 0.9])),
      })),
    )
    const result = await resolveSharedExpenseFxSnapshots({
      expenseDate: future.toISOString(),
      originalCurrency: usd,
      destinations: [eur],
      todayIso,
      fx: { fetchImpl: fetchImpl as unknown as FiatFetchImpl },
    })
    const futureIso = future.toISOString().slice(0, 10)
    expect(result.lookupDate).toBe(todayIso)
    expect(fetchImpl).toHaveBeenCalledWith(todayIso, 'USD', ['EUR'])
    expect(result.snapshots[0]).toMatchObject({
      lookupDate: todayIso,
      asOfDate: todayIso,
      expenseDate: futureIso,
    })
  })

  it('preserves a future-dated snapshot across UTC days and refreshes when the expense date changes', async () => {
    const futureExpenseDate = '2026-01-25T12:00:00.000Z'
    const firstFetch = vi.fn(fiatFetch(() => ({ rates: { EUR: 0.9 } })))
    const first = await resolveSharedExpenseFxSnapshots({
      expenseDate: futureExpenseDate,
      originalCurrency: usd,
      destinations: [eur],
      todayIso: '2026-01-15',
      fx: { fetchImpl: firstFetch as unknown as FiatFetchImpl },
    })
    expect(firstFetch).toHaveBeenCalledWith('2026-01-15', 'USD', ['EUR'])
    expect(first.snapshots[0]).toMatchObject({
      rate: 0.9,
      lookupDate: '2026-01-15',
      asOfDate: '2026-01-15',
      expenseDate: '2026-01-25',
    })
    const stored = serializeSharedExpenseFxSnapshots(first.snapshots)

    const nextDayFetch = vi.fn(fiatFetch(() => ({ rates: { EUR: 0.5 } })))
    const preserved = await resolveSharedExpenseFxSnapshots({
      expenseDate: futureExpenseDate,
      originalCurrency: usd,
      destinations: [eur],
      existingSnapshots: stored,
      todayIso: '2026-01-16',
      fx: { fetchImpl: nextDayFetch as unknown as FiatFetchImpl },
    })
    expect(nextDayFetch).not.toHaveBeenCalled()
    expect(preserved.snapshots).toEqual([
      expect.objectContaining({
        rate: 0.9,
        lookupDate: '2026-01-15',
        asOfDate: '2026-01-15',
        expenseDate: '2026-01-25',
      }),
    ])

    const changedDateFetch = vi.fn(fiatFetch(() => ({ rates: { EUR: 0.7 } })))
    const changed = await resolveSharedExpenseFxSnapshots({
      expenseDate: '2026-01-26T12:00:00.000Z',
      originalCurrency: usd,
      destinations: [eur],
      existingSnapshots: stored,
      todayIso: '2026-01-16',
      fx: { fetchImpl: changedDateFetch as unknown as FiatFetchImpl },
    })
    expect(changedDateFetch).toHaveBeenCalledTimes(1)
    expect(changedDateFetch).toHaveBeenCalledWith('2026-01-16', 'USD', ['EUR'])
    expect(changed.snapshots[0]).toMatchObject({
      rate: 0.7,
      lookupDate: '2026-01-16',
      expenseDate: '2026-01-26',
    })

    const sameDayDateChangeFetch = vi.fn(
      fiatFetch(() => ({ rates: { EUR: 0.85 } })),
    )
    clearCurrencyRateCache()
    const sameDayChange = await resolveSharedExpenseFxSnapshots({
      expenseDate: '2026-01-26T12:00:00.000Z',
      originalCurrency: usd,
      destinations: [eur],
      existingSnapshots: stored,
      todayIso: '2026-01-15',
      fx: { fetchImpl: sameDayDateChangeFetch as unknown as FiatFetchImpl },
    })
    expect(sameDayDateChangeFetch).toHaveBeenCalledTimes(1)
    expect(sameDayChange.snapshots[0]).toMatchObject({
      rate: 0.85,
      lookupDate: '2026-01-15',
      expenseDate: '2026-01-26',
    })
  })

  it('uses the previous expense date to preserve or refresh legacy snapshots without date metadata', async () => {
    const expenseDate = '2026-01-25T12:00:00.000Z'
    const legacyStored = serializeSharedExpenseFxSnapshots([
      {
        ...eurSnapshot,
        rate: 0.8,
        source: 'EXCHANGE',
        lookupDate: '2026-01-15',
        asOfDate: '2026-01-15',
      },
    ])
    const changedFetch = vi.fn(fiatFetch(() => ({ rates: { EUR: 0.6 } })))
    const refreshed = await resolveSharedExpenseFxSnapshots({
      expenseDate,
      previousExpenseDate: '2026-01-24T12:00:00.000Z',
      originalCurrency: usd,
      destinations: [eur],
      existingSnapshots: legacyStored,
      todayIso: '2026-01-16',
      fx: { fetchImpl: changedFetch as unknown as FiatFetchImpl },
    })
    expect(changedFetch).toHaveBeenCalledWith('2026-01-16', 'USD', ['EUR'])
    expect(refreshed.snapshots[0]).toMatchObject({
      rate: 0.6,
      lookupDate: '2026-01-16',
      expenseDate: '2026-01-25',
    })

    const unchangedFetch = vi.fn(fiatFetch(() => ({ rates: { EUR: 0.5 } })))
    const preserved = await resolveSharedExpenseFxSnapshots({
      expenseDate,
      previousExpenseDate: expenseDate,
      originalCurrency: usd,
      destinations: [eur],
      existingSnapshots: legacyStored,
      todayIso: '2026-01-16',
      fx: { fetchImpl: unchangedFetch as unknown as FiatFetchImpl },
    })
    expect(unchangedFetch).not.toHaveBeenCalled()
    expect(preserved.snapshots[0]).toMatchObject({
      rate: 0.8,
      lookupDate: '2026-01-15',
      asOfDate: '2026-01-15',
      expenseDate: '2026-01-25',
    })
  })

  it('keeps a future manual rate frozen across UTC days but refreshes it on a date change', async () => {
    const expenseDate = '2026-01-25T12:00:00.000Z'
    const manualRates = [{ destination: eur, rate: 0.8 }]
    const first = await resolveSharedExpenseFxSnapshots({
      expenseDate,
      originalCurrency: usd,
      destinations: [eur],
      manualRates,
      todayIso: '2026-01-15',
    })
    const stored = serializeSharedExpenseFxSnapshots(first.snapshots)
    const preserved = await resolveSharedExpenseFxSnapshots({
      expenseDate,
      originalCurrency: usd,
      destinations: [eur],
      existingSnapshots: stored,
      manualRates,
      todayIso: '2026-01-16',
    })
    expect(preserved.snapshots[0]).toMatchObject({
      rate: 0.8,
      source: 'CUSTOM',
      lookupDate: '2026-01-15',
      asOfDate: '2026-01-15',
      expenseDate: '2026-01-25',
    })
    const changed = await resolveSharedExpenseFxSnapshots({
      expenseDate: '2026-01-26T12:00:00.000Z',
      originalCurrency: usd,
      destinations: [eur],
      existingSnapshots: stored,
      manualRates,
      todayIso: '2026-01-16',
    })
    expect(changed.snapshots[0]).toMatchObject({
      rate: 0.8,
      source: 'CUSTOM',
      lookupDate: '2026-01-16',
      asOfDate: '2026-01-16',
      expenseDate: '2026-01-26',
    })
  })

  it('preserves matching stored snapshots across historical edits and refreshes when source/date/destination change', async () => {
    const fetchImpl = vi.fn(
      fiatFetch(({ base, quotes }) => ({
        rates: Object.fromEntries(
          quotes.map((quote) => [
            quote,
            base === 'USD' ? (quote === 'EUR' ? 1.1 : 160) : 0.75,
          ]),
        ),
      })),
    )
    const stored = serializeSharedExpenseFxSnapshots([
      { ...eurSnapshot, source: 'CUSTOM', rate: 0.8 },
    ])
    const preserved = await resolveSharedExpenseFxSnapshots({
      expenseDate: new Date('2026-01-15T18:00:00.000Z'),
      originalCurrency: usd,
      destinations: [eur],
      existingSnapshots: stored,
      fx: { fetchImpl: fetchImpl as unknown as FiatFetchImpl },
    })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(preserved.snapshots).toEqual([
      expect.objectContaining({
        rate: 0.8,
        source: 'CUSTOM',
        lookupDate: '2026-01-15',
      }),
    ])

    const refreshed = await resolveSharedExpenseFxSnapshots({
      expenseDate: new Date('2026-01-16T00:00:00.000Z'),
      originalCurrency: usd,
      destinations: [eur],
      existingSnapshots: stored,
      fx: { fetchImpl: fetchImpl as unknown as FiatFetchImpl },
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(refreshed.snapshots[0]).toMatchObject({
      rate: 1.1,
      source: 'EXCHANGE',
      lookupDate: '2026-01-16',
    })

    const changedSource = await resolveSharedExpenseFxSnapshots({
      expenseDate: new Date('2026-01-15T00:00:00.000Z'),
      originalCurrency: eur,
      destinations: [usd],
      existingSnapshots: stored,
      fx: { fetchImpl: fetchImpl as unknown as FiatFetchImpl },
    })
    expect(changedSource.snapshots).toHaveLength(1)
    expect(changedSource.snapshots[0]).toMatchObject({
      from: eur,
      to: usd,
      rate: 0.75,
    })
  })

  it('previews manual CUSTOM rates and converts obligations per destination', async () => {
    const fetchImpl = vi.fn(fiatFetch(() => ({ rates: { JPY: 150 } })))
    const preview = await previewSharedExpenseFx({
      expenseDate: new Date('2026-01-15T00:00:00.000Z'),
      originalCurrency: usd,
      obligations: [{ from: 'p-b', to: 'p-a', amount: 1001 }],
      destinations: [usd, eur, jpy],
      manualRates: [{ destination: eur, rate: 0.9 }],
      fx: { fetchImpl: fetchImpl as unknown as FiatFetchImpl },
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledWith('2026-01-15', 'USD', ['JPY'])
    expect(preview.snapshots).toEqual([
      expect.objectContaining({
        to: eur,
        rate: 0.9,
        source: 'CUSTOM',
        asOfDate: '2026-01-15',
      }),
      expect.objectContaining({
        to: jpy,
        rate: 150,
        source: 'EXCHANGE',
      }),
    ])
    expect(preview.destinations).toEqual([
      {
        destination: usd,
        snapshot: null,
        obligations: [{ from: 'p-b', to: 'p-a', amount: 1001 }],
      },
      {
        destination: eur,
        snapshot: expect.objectContaining({ rate: 0.9 }),
        obligations: [{ from: 'p-b', to: 'p-a', amount: 901 }],
      },
      {
        destination: jpy,
        snapshot: expect.objectContaining({ rate: 150 }),
        obligations: [{ from: 'p-b', to: 'p-a', amount: 1502 }],
      },
    ])
  })

  it('derives obligations in the original currency, not the converted ledger currency', () => {
    const row = storedExpenseRow({
      id: 'exp-fx',
      amount: 1100,
      originalAmount: 1000,
      originalCurrency: 'USD',
      conversionRate: 1.1,
      conversionSource: 'CUSTOM',
      paidByList: [{ participant: { id: 'p-a' }, shares: 1000 }],
      paidFor: [
        { participant: { id: 'p-a' }, shares: 1 },
        { participant: { id: 'p-b' }, shares: 1 },
      ],
    })
    const result = getSharedExpenseObligationsInOriginalCurrency(row, {
      currency: '€',
      currencyCode: 'EUR',
    })
    expect(result.originalCurrency).toEqual({
      currency: '$',
      currencyCode: 'USD',
    })
    expect(result.obligations).toEqual([
      { from: 'p-b', to: 'p-a', amount: 500 },
    ])
    expect(getExpenseObligationsInOriginalCurrency(balanceExpense())).toEqual([
      { from: 'p-b', to: 'p-a', amount: 150 },
    ])
  })

  it('converts safely across minor-unit scales and refuses missing or overflowing snapshots', () => {
    expect(
      convertSharedExpenseObligationAmount({
        amount: 10000,
        from: usd,
        to: jpy,
        snapshot: {
          ...eurSnapshot,
          to: jpy,
          rate: 150,
        },
      }),
    ).toBe(15_000)
    expect(
      convertSharedExpenseObligationAmount({
        amount: 100,
        from: usd,
        to: eur,
        snapshot: eurSnapshot,
      }),
    ).toBe(90)
    expect(
      tryConvertSharedExpenseObligationAmount({
        amount: 100,
        from: usd,
        to: usd,
      }),
    ).toBe(100)
    expect(
      tryConvertSharedExpenseObligationAmount({
        amount: 100,
        from: usd,
        to: eur,
        snapshot: null,
      }),
    ).toBeNull()
    expect(
      tryConvertSharedExpenseObligationAmount({
        amount: 100,
        from: usd,
        to: eur,
        snapshot: { ...eurSnapshot, from: eur, to: usd },
      }),
    ).toBeNull()
    expect(() =>
      convertSharedExpenseObligationAmount({
        amount: 100,
        from: usd,
        to: eur,
        snapshot: null,
      }),
    ).toThrowError(/frozen FX snapshot/i)
    expect(() =>
      convertSharedExpenseObligationAmount({
        amount: Number.MAX_SAFE_INTEGER,
        from: usd,
        to: eur,
        snapshot: { ...eurSnapshot, rate: 1e12 },
      }),
    ).toThrowError(/safe integer/i)
  })

  it('round-trips stored snapshots and ignores malformed entries on read', () => {
    const stored = serializeSharedExpenseFxSnapshots([
      eurSnapshot,
      { ...eurSnapshot, rate: 0.91 },
    ])
    expect(stored.version).toBe(1)
    expect(stored.snapshots).toHaveLength(1)
    expect(stored.snapshots[0]).toMatchObject({ rate: 0.91 })
    expect(parseSharedExpenseFxSnapshots(stored)).toEqual(stored.snapshots)
    expect(
      parseSharedExpenseFxSnapshots({
        version: 1,
        snapshots: [
          eurSnapshot,
          { ...eurSnapshot, rate: 0 },
          { ...eurSnapshot, to: usd },
          'broken',
        ],
      }),
    ).toEqual([eurSnapshot])
    expect(parseSharedExpenseFxSnapshots(null)).toEqual([])
    expect(parseSharedExpenseFxSnapshots('not json')).toEqual([])
  })
})
