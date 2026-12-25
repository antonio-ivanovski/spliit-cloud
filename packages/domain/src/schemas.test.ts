import { getCurrency } from './currency'
import {
  createExpenseFormInputSchema,
  defaultSplitSchema,
  expenseApiSchema,
  expenseFormInputSchema,
  friendFormSchema,
  groupFormSchema,
  splitPresetSchema,
} from './schemas'

const baseInput = {
  expenseDay: '2025-01-01',
  expenseTime: '12:00',
  expenseTimeZone: 'UTC',
  title: 'Dinner',
  category: 'general',
  amount: 10,
  originalCurrency: '',
  conversionRate: undefined,
  conversionType: undefined,
  paidBySplitMode: 'EVENLY',
  paidByList: [{ participant: 'p0', shares: 1 }],
  paidFor: [{ participant: 'p0', shares: 1 }],
  isMultiPayer: false,
  splitMode: 'EVENLY',
  documents: [],
  notes: undefined,
  recurrenceRule: 'NONE',
}

const baseApi = {
  expenseDate: new Date('2025-01-01T00:00:00.000Z'),
  expenseTimeZone: 'UTC',
  title: 'Dinner',
  category: 'general',
  amount: 1000,
  paidBySplitMode: 'EVENLY',
  paidByList: [{ participant: 'p0', shares: 1 }],
  paidFor: [{ participant: 'p0', shares: 1 }],
  isMultiPayer: false,
  splitMode: 'EVENLY',
  documents: [],
  notes: undefined,
  recurrenceRule: 'NONE',
}

describe('expenseFormInputSchema', () => {
  it('validates required fields', () => {
    const result = expenseFormInputSchema.safeParse(baseInput)
    expect(result.success).toBe(true)
  })

  it('rejects malformed times but accepts DST-normalized wall times', () => {
    expect(
      expenseFormInputSchema.safeParse({ ...baseInput, expenseTime: '24:00' })
        .success,
    ).toBe(false)
    expect(
      expenseFormInputSchema.safeParse({
        ...baseInput,
        expenseDay: '2026-03-29',
        expenseTime: '02:30',
        expenseTimeZone: 'Europe/Skopje',
      }).success,
    ).toBe(true)
  })

  it('does not report zero shares while the amount itself is zero', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      amount: 0,
      paidByList: [{ participant: 'p0', shares: 0 }],
      paidFor: [{ participant: 'p0', shares: 0 }],
    })

    expect(result.success).toBe(false)
    if (result.success) return
    expect(
      result.error.issues.some((issue) => issue.message === 'amountNotZero'),
    ).toBe(true)
    expect(
      result.error.issues.some((issue) => issue.message === 'noZeroShares'),
    ).toBe(false)
  })

  it('allows valid recurring rules', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      recurrenceRule: 'MONTHLY',
    })
    expect(result.success).toBe(true)
  })

  it('fails when title is missing', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      title: undefined,
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid split mode', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'INVALID_MODE',
    })
    expect(result.success).toBe(false)
  })

  it('BY_PERCENTAGE: requires display percentages that sum to 100 within drift', () => {
    // sum < 100 (60 + 30 = 90)
    const less = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { participant: 'p0', shares: 60 },
        { participant: 'p1', shares: 30 },
      ],
    })
    expect(less.success).toBe(false)

    // sum > 100 (60 + 50 = 110)
    const more = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { participant: 'p0', shares: 60 },
        { participant: 'p1', shares: 50 },
      ],
    })
    expect(more.success).toBe(false)

    // sum == 100 (60 + 40 = 100)
    const ok = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { participant: 'p0', shares: 60 },
        { participant: 'p1', shares: 40 },
      ],
    })
    expect(ok.success).toBe(true)
  })

  it('BY_AMOUNT: requires major-unit shares that sum to amount', () => {
    // sum < amount (3 + 4 = 7 < 10)
    const less = expenseFormInputSchema.safeParse({
      ...baseInput,
      amount: 10,
      splitMode: 'BY_AMOUNT',
      paidFor: [
        { participant: 'p0', shares: 3 },
        { participant: 'p1', shares: 4 },
      ],
    })
    expect(less.success).toBe(false)

    // sum > amount (6 + 7 = 13 > 10)
    const more = expenseFormInputSchema.safeParse({
      ...baseInput,
      amount: 10,
      splitMode: 'BY_AMOUNT',
      paidFor: [
        { participant: 'p0', shares: 6 },
        { participant: 'p1', shares: 7 },
      ],
    })
    expect(more.success).toBe(false)

    // sum == amount (6 + 4 = 10)
    const ok = expenseFormInputSchema.safeParse({
      ...baseInput,
      amount: 10,
      splitMode: 'BY_AMOUNT',
      paidFor: [
        { participant: 'p0', shares: 6 },
        { participant: 'p1', shares: 4 },
      ],
    })
    expect(ok.success).toBe(true)
  })

  it('BY_PERCENTAGE: accepts percentages with sub-percent precision (within ±0.01 drift)', () => {
    // 33.33 + 33.33 + 33.34 = 100 within tolerance
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { participant: 'p0', shares: 33.33 },
        { participant: 'p1', shares: 33.33 },
        { participant: 'p2', shares: 33.34 },
      ],
    })
    expect(result.success).toBe(true)
  })

  it('BY_AMOUNT: accepts decimal major-unit amounts and shares', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      amount: 12.5,
      splitMode: 'BY_AMOUNT',
      paidFor: [
        { participant: 'p0', shares: 5 },
        { participant: 'p1', shares: 7.5 },
      ],
    })
    expect(result.success).toBe(true)
  })

  it('coerces string shares to numbers (lets BY_AMOUNT inputs keep in-progress decimals like "10.")', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      paidFor: [{ participant: 'p0', shares: '1.5' as unknown as number }],
    })
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.paidFor[0]?.shares).toBe(1.5)
  })

  it('rejects NaN shares as invalidNumber (partial inputs like "-")', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'BY_AMOUNT',
      paidFor: [{ participant: 'p0', shares: Number('-') }],
    })

    expect(result.success).toBe(false)
    if (result.success) return
    expect(
      result.error.issues.some(
        (issue) =>
          issue.message === 'invalidNumber' &&
          issue.path.join('.') === 'paidFor.0.shares',
      ),
    ).toBe(true)
  })

  it('preserves display percentages verbatim — no x100 transform', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { participant: 'p0', shares: 70 },
        { participant: 'p1', shares: 30 },
      ],
    })
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.paidFor).toEqual([
      { participant: 'p0', shares: 70 },
      { participant: 'p1', shares: 30 },
    ])
  })

  it('coerces item and remainder BY_AMOUNT shares from text inputs', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      amount: 10,
      splitMode: 'ITEMIZED',
      items: [
        {
          title: 'Coffee',
          unitPrice: '10.00',
          quantity: '1',
          splitMode: 'BY_AMOUNT',
          paidFor: [{ participant: 'p0', shares: '10.' }],
        },
      ],
      itemizedRemainder: {
        splitMode: 'BY_AMOUNT',
        paidFor: [{ participant: 'p0', shares: '1.00' }],
      },
    })
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.items?.[0]?.paidFor[0]?.shares).toBe(10)
    expect(result.data.itemizedRemainder?.paidFor[0]?.shares).toBe(1)
  })

  it('BY_SHARES: accepts display values with two decimals and rejects a third', () => {
    const ok = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'BY_SHARES',
      paidFor: [
        { participant: 'p0', shares: 0.5 },
        { participant: 'p1', shares: 1.1 },
        { participant: 'p2', shares: 25.75 },
      ],
    })
    expect(ok.success).toBe(true)

    const bad = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'BY_SHARES',
      paidFor: [{ participant: 'p0', shares: 1.001 }],
    })
    expect(bad.success).toBe(false)
  })

  it('BY_SHARES: enforces the display range (0.01–1,000,000)', () => {
    const zero = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'BY_SHARES',
      paidFor: [{ participant: 'p0', shares: 0 }],
    })
    expect(zero.success).toBe(false)

    const overMax = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'BY_SHARES',
      paidFor: [{ participant: 'p0', shares: 1_000_000.01 }],
    })
    expect(overMax.success).toBe(false)

    const atMax = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'BY_SHARES',
      paidFor: [{ participant: 'p0', shares: 1_000_000 }],
    })
    expect(atMax.success).toBe(true)
  })
})

describe('expenseApiSchema', () => {
  it('validates required fields', () => {
    const result = expenseApiSchema.safeParse(baseApi)
    expect(result.success).toBe(true)
  })

  it('requires an expense instant and timezone', () => {
    expect(
      expenseApiSchema.safeParse({ ...baseApi, expenseDate: undefined })
        .success,
    ).toBe(false)
    expect(
      expenseApiSchema.safeParse({
        ...baseApi,
        expenseTimeZone: undefined,
      }).success,
    ).toBe(false)
  })

  it('normalizes expense instants to whole seconds', () => {
    const result = expenseApiSchema.parse({
      ...baseApi,
      expenseDate: new Date('2025-01-01T00:00:00.987Z'),
    })
    expect(result.expenseDate.toISOString()).toBe('2025-01-01T00:00:00.000Z')
  })

  it('allows valid recurring rules', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      recurrenceRule: 'MONTHLY',
    })
    expect(result.success).toBe(true)
  })

  it('fails when title is missing', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      title: undefined,
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid split mode', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      splitMode: 'INVALID_MODE',
    })
    expect(result.success).toBe(false)
  })

  it('BY_PERCENTAGE: requires basis points summing to 10000', () => {
    const less = expenseApiSchema.safeParse({
      ...baseApi,
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { participant: 'p0', shares: 6000 },
        { participant: 'p1', shares: 3000 },
      ],
    })
    expect(less.success).toBe(false)

    const more = expenseApiSchema.safeParse({
      ...baseApi,
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { participant: 'p0', shares: 6000 },
        { participant: 'p1', shares: 5000 },
      ],
    })
    expect(more.success).toBe(false)

    const ok = expenseApiSchema.safeParse({
      ...baseApi,
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { participant: 'p0', shares: 7000 },
        { participant: 'p1', shares: 3000 },
      ],
    })
    expect(ok.success).toBe(true)
  })

  it('BY_PERCENTAGE: rejects display percentages (60) that look like they should be basis points (6000)', () => {
    // 60 + 40 = 100, not 10000 — schema rejects as basis points underflow.
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { participant: 'p0', shares: 60 },
        { participant: 'p1', shares: 40 },
      ],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues[0].message).toBe('percentageSum')
  })

  it('BY_AMOUNT: requires integer-cent shares summing to amount', () => {
    const less = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      splitMode: 'BY_AMOUNT',
      paidFor: [
        { participant: 'p0', shares: 300 },
        { participant: 'p1', shares: 400 },
      ],
    })
    expect(less.success).toBe(false)

    const more = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      splitMode: 'BY_AMOUNT',
      paidFor: [
        { participant: 'p0', shares: 600 },
        { participant: 'p1', shares: 700 },
      ],
    })
    expect(more.success).toBe(false)

    const ok = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      splitMode: 'BY_AMOUNT',
      paidFor: [
        { participant: 'p0', shares: 600 },
        { participant: 'p1', shares: 400 },
      ],
    })
    expect(ok.success).toBe(true)
  })

  it('BY_AMOUNT: rejects display-major-unit shares (sum 12.5 ≠ amount 1000)', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      splitMode: 'BY_AMOUNT',
      paidFor: [
        { participant: 'p0', shares: 7 },
        { participant: 'p1', shares: 5 },
      ],
    })
    expect(result.success).toBe(false)
  })

  it('rejects string shares outright', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      paidFor: [{ participant: 'p0', shares: '1' as unknown as number }],
    })
    expect(result.success).toBe(false)
  })

  it('rejects non-integer shares (basis points / cents must be integers)', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      paidFor: [{ participant: 'p0', shares: 1.5 }],
    })
    expect(result.success).toBe(false)
  })

  it('rejects malformed item totals and accepts documentation-only items', () => {
    const invalid = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 1000 }],
      items: [
        {
          title: 'Coffee',
          unitPrice: 1000,
          quantity: 1000,
          amount: 1000,
          splitMode: 'BY_AMOUNT',
          paidFor: [{ participant: 'p0', shares: 900 }],
        },
      ],
    })
    expect(invalid.success).toBe(false)

    const invalidPercentage = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 1000 }],
      items: [
        {
          title: 'Coffee',
          unitPrice: 1000,
          quantity: 1000,
          amount: 1000,
          splitMode: 'BY_PERCENTAGE',
          paidFor: [
            { participant: 'p0', shares: 6000 },
            { participant: 'p1', shares: 3000 },
          ],
        },
      ],
    })
    expect(invalidPercentage.success).toBe(false)

    const documentationOnly = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      splitMode: 'EVENLY',
      items: [
        {
          title: 'Receipt detail',
          unitPrice: 1000,
          quantity: 1000,
          amount: 1000,
          splitMode: 'BY_AMOUNT',
          paidFor: [],
        },
      ],
    })
    expect(documentationOnly.success).toBe(true)
  })

  it('BY_SHARES: accepts stored fixed units within the product range', () => {
    // 100 fixed units = 1 displayed share; 110 = 1.1; 50 = 0.5.
    const ok = expenseApiSchema.safeParse({
      ...baseApi,
      splitMode: 'BY_SHARES',
      paidFor: [
        { participant: 'p0', shares: 100 },
        { participant: 'p1', shares: 110 },
      ],
    })
    expect(ok.success).toBe(true)
  })

  it('BY_SHARES: rejects fixed units below 1 and above the product maximum', () => {
    const below = expenseApiSchema.safeParse({
      ...baseApi,
      splitMode: 'BY_SHARES',
      paidFor: [{ participant: 'p0', shares: 0 }],
    })
    expect(below.success).toBe(false)

    const above = expenseApiSchema.safeParse({
      ...baseApi,
      splitMode: 'BY_SHARES',
      paidFor: [{ participant: 'p0', shares: 100_000_001 }],
    })
    expect(above.success).toBe(false)
    if (above.success) return
    expect(
      above.error.issues.some((issue) => issue.message === 'sharesInvalid'),
    ).toBe(true)
  })

  it('BY_SHARES: does not apply the fixed-unit maximum to percentage or amount modes', () => {
    // A 70% / 30% split (7000/3000 basis points) and a $10 BY_AMOUNT
    // (1000 cents) must still validate — the share maximum only applies
    // to BY_SHARES rows.
    const percentage = expenseApiSchema.safeParse({
      ...baseApi,
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { participant: 'p0', shares: 7000 },
        { participant: 'p1', shares: 3000 },
      ],
    })
    expect(percentage.success).toBe(true)

    const amount = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      splitMode: 'BY_AMOUNT',
      paidFor: [{ participant: 'p0', shares: 1000 }],
    })
    expect(amount.success).toBe(true)
  })

  it('item BY_SHARES: validates the fixed-unit range for item paidFor rows', () => {
    const badItem = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 1000 }],
      items: [
        {
          title: 'Coffee',
          unitPrice: 1000,
          quantity: 1000,
          amount: 1000,
          splitMode: 'BY_SHARES',
          paidFor: [{ participant: 'p0', shares: 0 }],
        },
      ],
    })
    expect(badItem.success).toBe(false)
  })

  it('itemized remainder BY_SHARES: validates the fixed-unit range', () => {
    const badRemainder = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 2000,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 2000 }],
      items: [
        {
          title: 'Coffee',
          unitPrice: 1000,
          quantity: 1000,
          amount: 1000,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
      itemizedRemainder: {
        splitMode: 'BY_SHARES',
        paidFor: [{ participant: 'p0', shares: 0 }],
      },
    })
    expect(badRemainder.success).toBe(false)
  })

  it('BY_SHARES: rejects negative stored paid-by shares (signed values are BY_AMOUNT-only)', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      paidBySplitMode: 'BY_SHARES',
      paidByList: [{ participant: 'p0', shares: -50 }],
      splitMode: 'BY_SHARES',
      paidFor: [{ participant: 'p0', shares: 100 }],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    const issues = result.error.issues.filter(
      (issue) => issue.path.join('.') === 'paidByList.0.shares',
    )
    expect(issues.some((issue) => issue.message === 'sharesInvalid')).toBe(true)
  })

  it('item BY_SHARES: rejects negative stored shares with the issue on the shares field', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 1000 }],
      items: [
        {
          title: 'Coffee',
          unitPrice: 1000,
          quantity: 1000,
          amount: 1000,
          splitMode: 'BY_SHARES',
          paidFor: [{ participant: 'p0', shares: -50 }],
        },
      ],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    const issues = result.error.issues.filter(
      (issue) => issue.path.join('.') === 'items.0.paidFor.0.shares',
    )
    expect(issues.some((issue) => issue.message === 'sharesInvalid')).toBe(true)
  })

  it('itemized remainder BY_SHARES: errors point at itemizedRemainder.paidFor[i].shares', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 2000,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 2000 }],
      items: [
        {
          title: 'Coffee',
          unitPrice: 1000,
          quantity: 1000,
          amount: 1000,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
      itemizedRemainder: {
        splitMode: 'BY_SHARES',
        paidFor: [{ participant: 'p0', shares: 100_000_001 }],
      },
    })
    expect(result.success).toBe(false)
    if (result.success) return
    const issues = result.error.issues.filter(
      (issue) => issue.path.join('.') === 'itemizedRemainder.paidFor.0.shares',
    )
    expect(issues.some((issue) => issue.message === 'sharesInvalid')).toBe(true)
  })

  it('proportional remainder: canonical empty payload passes a nonzero remainder', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 10000,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 10000 }],
      items: [
        {
          title: 'A',
          unitPrice: 8591,
          quantity: 1000,
          amount: 8591,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
        {
          title: 'B',
          unitPrice: 500,
          quantity: 1000,
          amount: 500,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p1', shares: 1 }],
        },
      ],
      itemizedRemainder: {
        allocationMode: 'PROPORTIONAL',
        splitMode: 'EVENLY',
        paidFor: [],
      },
    })
    expect(result.success).toBe(true)
  })

  it('proportional remainder: mixed-sign ratios fail without falling back', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 1000 }],
      items: [
        {
          title: 'A',
          unitPrice: 1000,
          quantity: 1000,
          amount: 1000,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
        {
          title: 'Refund',
          unitPrice: -200,
          quantity: 1000,
          amount: -200,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p1', shares: 1 }],
        },
      ],
      itemizedRemainder: {
        allocationMode: 'PROPORTIONAL',
        splitMode: 'EVENLY',
        paidFor: [],
      },
    })
    expect(result.success).toBe(false)
    if (result.success) return
    const issues = result.error.issues.filter(
      (issue) => issue.path.join('.') === 'itemizedRemainder.paidFor',
    )
    expect(
      issues.some((issue) => issue.message === 'proportionalInvalidRatios'),
    ).toBe(true)
  })

  it('proportional remainder: zero remainder needs no basis', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 500,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 500 }],
      items: [
        {
          title: 'A',
          unitPrice: 500,
          quantity: 1000,
          amount: 500,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
      itemizedRemainder: {
        allocationMode: 'PROPORTIONAL',
        splitMode: 'EVENLY',
        paidFor: [],
      },
    })
    expect(result.success).toBe(true)
  })

  it('itemized remainder without allocationMode parses as custom allocation', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 2000,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 2000 }],
      items: [
        {
          title: 'Coffee',
          unitPrice: 1000,
          quantity: 1000,
          amount: 1000,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
      itemizedRemainder: {
        splitMode: 'EVENLY',
        paidFor: [{ participant: 'p0', shares: 1 }],
      },
    })
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.itemizedRemainder?.allocationMode).toBe('CUSTOM')
  })
})

describe('expenseFormInputSchema nested BY_SHARES rows', () => {
  const itemizedInput = {
    ...baseInput,
    amount: 10,
    splitMode: 'ITEMIZED',
    items: [
      {
        title: 'Coffee',
        unitPrice: 5,
        quantity: 1,
        splitMode: 'EVENLY',
        paidFor: [{ participant: 'p0', shares: 1 }],
      },
    ],
    itemizedRemainder: {
      splitMode: 'BY_SHARES',
      paidFor: [{ participant: 'p0', shares: 1 }],
    },
  }

  it('rejects an item BY_SHARES row above the display maximum with the issue on the shares field', () => {
    const result = expenseFormInputSchema.safeParse({
      ...itemizedInput,
      items: [
        {
          title: 'Coffee',
          unitPrice: 5,
          quantity: 1,
          splitMode: 'BY_SHARES',
          paidFor: [{ participant: 'p0', shares: 1_000_000.01 }],
        },
      ],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    const issues = result.error.issues.filter(
      (issue) => issue.path.join('.') === 'items.0.paidFor.0.shares',
    )
    expect(issues.some((issue) => issue.message === 'sharesInvalid')).toBe(true)
  })

  it('rejects an item BY_SHARES row with a third decimal place', () => {
    const result = expenseFormInputSchema.safeParse({
      ...itemizedInput,
      items: [
        {
          title: 'Coffee',
          unitPrice: 5,
          quantity: 1,
          splitMode: 'BY_SHARES',
          paidFor: [{ participant: 'p0', shares: 1.001 }],
        },
      ],
    })
    expect(result.success).toBe(false)
  })

  it('accepts exact display min and max for item rows', () => {
    const atMin = expenseFormInputSchema.safeParse({
      ...itemizedInput,
      items: [
        {
          title: 'Coffee',
          unitPrice: 5,
          quantity: 1,
          splitMode: 'BY_SHARES',
          paidFor: [{ participant: 'p0', shares: 0.01 }],
        },
      ],
    })
    expect(atMin.success).toBe(true)

    const atMax = expenseFormInputSchema.safeParse({
      ...itemizedInput,
      items: [
        {
          title: 'Coffee',
          unitPrice: 5,
          quantity: 1,
          splitMode: 'BY_SHARES',
          paidFor: [{ participant: 'p0', shares: 1_000_000 }],
        },
      ],
    })
    expect(atMax.success).toBe(true)
  })

  it('rejects an itemized-remainder BY_SHARES row outside the display range with a prefixed path', () => {
    const zero = expenseFormInputSchema.safeParse({
      ...itemizedInput,
      itemizedRemainder: {
        splitMode: 'BY_SHARES',
        paidFor: [{ participant: 'p0', shares: 0 }],
      },
    })
    expect(zero.success).toBe(false)
    if (zero.success) return
    const issues = zero.error.issues.filter(
      (issue) => issue.path.join('.') === 'itemizedRemainder.paidFor.0.shares',
    )
    expect(issues.some((issue) => issue.message === 'sharesInvalid')).toBe(true)
  })
})

describe('signed item amounts', () => {
  it('accepts a negative item and a discount within a positive expense', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'ITEMIZED',
      items: [
        {
          title: 'Subtotal',
          unitPrice: 12,
          quantity: 1,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
        {
          title: 'Discount',
          unitPrice: -2,
          quantity: 1,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
    })

    expect(result.success).toBe(true)
  })

  it('accepts signed BY_AMOUNT rows for a negative item', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      amount: -5,
      splitMode: 'ITEMIZED',
      items: [
        {
          title: 'Refund',
          unitPrice: -5,
          quantity: 1,
          splitMode: 'BY_AMOUNT',
          paidFor: [{ participant: 'p0', shares: -5 }],
        },
      ],
    })

    expect(result.success).toBe(true)
  })

  it('rejects zero item amounts with the shared zero-amount error', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      splitMode: 'ITEMIZED',
      items: [
        {
          title: 'Empty',
          unitPrice: 0,
          quantity: 1,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
    })

    expect(result.success).toBe(false)
    if (result.success) return
    expect(
      result.error.issues.some(
        (issue) =>
          issue.path.join('.') === 'items.0.unitPrice' &&
          issue.message === 'amountNotZero',
      ),
    ).toBe(true)
  })
})

describe('defaultSplitSchema', () => {
  const baseDefault = {
    splitMode: 'BY_SHARES' as const,
    paidFor: [{ participant: 'p0', shares: 100 }],
  }

  it('accepts stored fixed units within the product range', () => {
    expect(
      defaultSplitSchema.safeParse({
        splitMode: 'BY_SHARES',
        paidFor: [
          { participant: 'p0', shares: 50 },
          { participant: 'p1', shares: 110 },
        ],
      }).success,
    ).toBe(true)
  })

  it('rejects negative BY_SHARES shares (no absolute-magnitude forgiveness)', () => {
    const result = defaultSplitSchema.safeParse({
      ...baseDefault,
      paidFor: [{ participant: 'p0', shares: -100 }],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    const issues = result.error.issues.filter(
      (issue) => issue.path.join('.') === 'paidFor.0.shares',
    )
    expect(issues.some((issue) => issue.message === 'sharesInvalid')).toBe(true)
  })

  it('rejects shares below 1 and above MAX_STORED_SHARES', () => {
    const below = defaultSplitSchema.safeParse({
      ...baseDefault,
      paidFor: [{ participant: 'p0', shares: 0 }],
    })
    expect(below.success).toBe(false)

    const above = defaultSplitSchema.safeParse({
      ...baseDefault,
      paidFor: [{ participant: 'p0', shares: 100_000_001 }],
    })
    expect(above.success).toBe(false)
  })

  it('accepts the exact stored maximum', () => {
    expect(
      defaultSplitSchema.safeParse({
        ...baseDefault,
        paidFor: [{ participant: 'p0', shares: 100_000_000 }],
      }).success,
    ).toBe(true)
  })
})

describe('splitPresetSchema', () => {
  it('accepts evenly presets and supported fixed-point modes', () => {
    expect(
      splitPresetSchema.safeParse({
        target: 'PAID_FOR',
        splitMode: 'EVENLY',
        participants: [{ participant: 'p0', shares: 1 }],
      }).success,
    ).toBe(true)
    expect(
      splitPresetSchema.safeParse({
        target: 'PAID_BY',
        splitMode: 'BY_SHARES',
        participants: [
          { participant: 'p0', shares: 50 },
          { participant: 'p1', shares: 110 },
        ],
      }).success,
    ).toBe(true)
    expect(
      splitPresetSchema.safeParse({
        target: 'PAID_FOR',
        splitMode: 'BY_PERCENTAGE',
        participants: [
          { participant: 'p0', shares: 2500 },
          { participant: 'p1', shares: 7500 },
        ],
      }).success,
    ).toBe(true)
  })

  it('rejects duplicate participants, empty rows, invalid shares, and unsupported modes', () => {
    expect(
      splitPresetSchema.safeParse({
        target: 'PAID_FOR',
        splitMode: 'EVENLY',
        participants: [
          { participant: 'p0', shares: 1 },
          { participant: 'p0', shares: 1 },
        ],
      }).success,
    ).toBe(false)
    expect(
      splitPresetSchema.safeParse({
        target: 'PAID_FOR',
        splitMode: 'BY_SHARES',
        participants: [],
      }).success,
    ).toBe(false)
    expect(
      splitPresetSchema.safeParse({
        target: 'PAID_FOR',
        splitMode: 'BY_SHARES',
        participants: [{ participant: 'p0', shares: 0 }],
      }).success,
    ).toBe(false)
    expect(
      splitPresetSchema.safeParse({
        target: 'PAID_FOR',
        splitMode: 'BY_PERCENTAGE',
        participants: [{ participant: 'p0', shares: 9999 }],
      }).success,
    ).toBe(false)
    expect(
      splitPresetSchema.safeParse({
        target: 'PAID_FOR',
        splitMode: 'BY_AMOUNT',
        participants: [{ participant: 'p0', shares: 100 }],
      }).success,
    ).toBe(false)
    expect(
      splitPresetSchema.safeParse({
        target: 'PAID_FOR',
        splitMode: 'ITEMIZED',
        participants: [{ participant: 'p0', shares: 1 }],
      }).success,
    ).toBe(false)
  })
})

describe('paidByList signed and migrated shapes', () => {
  it('expenseFormInputSchema: negative income expense with signed payer shares validates', () => {
    // amount is negative, paidByList shares are negative.
    // Sum (-7 + -3 = -10) must equal amount (-10) in major units.
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      amount: -10,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [
        { participant: 'p0', shares: -7 },
        { participant: 'p1', shares: -3 },
      ],
    })
    expect(result.success).toBe(true)
  })

  it('expenseFormInputSchema: positive expense with negative payer shares fails the sum check', () => {
    const result = expenseFormInputSchema.safeParse({
      ...baseInput,
      amount: 10,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [
        { participant: 'p0', shares: -7 },
        { participant: 'p1', shares: -3 },
      ],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    expect(
      result.error.issues.some((i) => i.message === 'paidByAmountSum'),
    ).toBe(true)
  })

  it('same-currency: absent conversion validates paidBy against amount', () => {
    const ok = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: 'p0', shares: 1000 }],
    })
    expect(ok.success).toBe(true)
  })

  it('cross-currency: paidBy shares must sum to expense-currency amount', () => {
    // amount is expense-currency input; shares must match amount (not ledger).
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 10000,
      conversion: { type: 'custom', currency: 'USD', rate: 0.92 },
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: 'p0', shares: 9200 }],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    expect(
      result.error.issues.some((i) => i.message === 'paidByAmountSum'),
    ).toBe(true)
  })
})

describe('expense conversion currency validation', () => {
  it('rejects prototype-like conversion currency keys', () => {
    for (const currency of [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
    ]) {
      const result = expenseApiSchema.safeParse({
        ...baseApi,
        conversion: { type: 'custom', currency, rate: 1 },
      })
      expect(result.success).toBe(false)
      if (result.success) continue
      expect(
        result.error.issues.some(
          (issue) => issue.message === 'currencyInvalid',
        ),
      ).toBe(true)
    }
  })
})

describe('signed API item amounts', () => {
  it('accepts a positive expense with a negative discount item', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      splitMode: 'ITEMIZED',
      items: [
        {
          title: 'Subtotal',
          unitPrice: 1200,
          quantity: 1000,
          amount: 1200,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
        {
          title: 'Discount',
          unitPrice: -200,
          quantity: 1000,
          amount: -200,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
    })

    expect(result.success).toBe(true)
  })

  it('accepts a negative item with signed BY_AMOUNT allocations', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: -500,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 500 }],
      items: [
        {
          title: 'Refund',
          unitPrice: -500,
          quantity: 1000,
          amount: -500,
          splitMode: 'BY_AMOUNT',
          paidFor: [{ participant: 'p0', shares: -500 }],
        },
      ],
    })

    expect(result.success).toBe(true)
  })
})

describe('cross-currency paidByList BY_AMOUNT', () => {
  it('expenseApiSchema: custom conversion with shares summing to amount is valid', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      conversion: { type: 'custom', currency: 'EUR', rate: 61 },
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: 'p0', shares: 1000 }],
    })
    expect(result.success).toBe(true)
  })

  it('expenseApiSchema: custom conversion with shares not summing to amount is invalid', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      conversion: { type: 'custom', currency: 'EUR', rate: 61 },
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: 'p0', shares: 100 }],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    expect(
      result.error.issues.some((i) => i.message === 'paidByAmountSum'),
    ).toBe(true)
  })

  it('expenseApiSchema: absent conversion validates against amount', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 1000,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: 'p0', shares: 1000 }],
    })
    expect(result.success).toBe(true)
  })

  it('expenseApiSchema: validates converted itemized items against amount', () => {
    const result = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 20100,
      conversion: { type: 'custom', currency: 'ARS', rate: 0.00059 },
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 20100 }],
      items: [
        {
          title: 'beer',
          unitPrice: 1,
          // Stored milli-units: 100_000 = 100 units × 1 minor unit.
          quantity: 100_000,
          amount: 100,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
    })

    expect(result.success).toBe(true)
  })
})

describe('groupFormSchema', () => {
  it('validates group creation', () => {
    const result = groupFormSchema.safeParse({
      name: 'Weekend Trip',
      information: 'Beach vacation',
      currency: '$',
      currencyCode: 'USD',
      participants: [{ name: 'Alice' }, { name: 'Bob' }],
    })

    expect(result.success).toBe(true)
  })

  it('accepts an emoji, the declined sentinel, and palette colors', () => {
    const base = {
      name: 'Weekend Trip',
      currency: '$',
      currencyCode: 'USD',
      participants: [{ name: 'Alice' }],
    }
    expect(
      groupFormSchema.safeParse({ ...base, emoji: '🏝️', color: 'teal' })
        .success,
    ).toBe(true)
    expect(groupFormSchema.safeParse({ ...base, emoji: '' }).success).toBe(true)
    expect(
      groupFormSchema.safeParse({ ...base, emoji: undefined, color: null })
        .success,
    ).toBe(true)
  })

  it('accepts an omitted or valid default settlement view and rejects unknown values', () => {
    const base = {
      name: 'Weekend Trip',
      currency: '$',
      currencyCode: 'USD',
      participants: [{ name: 'Alice' }],
    }
    const omitted = groupFormSchema.safeParse(base)
    expect(omitted.success).toBe(true)
    if (omitted.success)
      expect(omitted.data.defaultSettlementView).toBeUndefined()

    expect(
      groupFormSchema.safeParse({
        ...base,
        defaultSettlementView: 'SIMPLIFIED',
      }).success,
    ).toBe(true)
    expect(
      groupFormSchema.safeParse({ ...base, defaultSettlementView: 'DIRECT' })
        .success,
    ).toBe(true)
    expect(
      groupFormSchema.safeParse({ ...base, defaultSettlementView: 'OTHER' })
        .success,
    ).toBe(false)
  })

  it('normalizes a custom hex color to lowercase on parse', () => {
    const result = groupFormSchema.safeParse({
      name: 'Weekend Trip',
      currency: '$',
      currencyCode: 'USD',
      color: '#A1B2C3',
      participants: [{ name: 'Alice' }],
    })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.color).toBe('#a1b2c3')

    expect(
      groupFormSchema.safeParse({
        name: 'Weekend Trip',
        currency: '$',
        currencyCode: 'USD',
        color: '#abc',
        participants: [{ name: 'Alice' }],
      }).success,
    ).toBe(false)
  })

  it('rejects non-emoji values and unknown colors', () => {
    const base = {
      name: 'Weekend Trip',
      currency: '$',
      currencyCode: 'USD',
      participants: [{ name: 'Alice' }],
    }
    expect(groupFormSchema.safeParse({ ...base, emoji: 'trip' }).success).toBe(
      false,
    )
    expect(groupFormSchema.safeParse({ ...base, emoji: '🏝️🎉' }).success).toBe(
      false,
    )
    expect(
      groupFormSchema.safeParse({ ...base, color: 'chartreuse' }).success,
    ).toBe(false)
  })

  it('requires at least 1 participant (business logic requires 2)', () => {
    // Single participant passes schema validation
    const resultOne = groupFormSchema.safeParse({
      name: 'Solo Trip',
      currency: '$',
      currencyCode: 'USD',
      participants: [{ name: 'Alice' }],
    })

    expect(resultOne.success).toBe(true) // Current behavior

    // Zero participants fails
    const resultZero = groupFormSchema.safeParse({
      name: 'Trip',
      currency: '$',
      currencyCode: 'USD',
      participants: [],
    })

    expect(resultZero.success).toBe(false)

    // Note: Business logic should enforce 2+ participants
    // This test documents current schema behavior
  })
})

// ── friendFormSchema tests ─────────────────────────────────────────
describe('friendFormSchema', () => {
  it('accepts exactly peerAccountId mode — only peerAccountId + currency set, validates successfully', () => {
    const result = friendFormSchema.safeParse({
      peerAccountId: 'some-account-id',
      currency: '$',
    })
    expect(result.success).toBe(true)
  })

  it('accepts exactly peerEmail mode — only peerEmail + currency set, validates successfully', () => {
    const result = friendFormSchema.safeParse({
      peerEmail: 'friend@example.com',
      currency: '$',
      timeZone: 'UTC',
    })
    expect(result.success).toBe(true)
  })

  it('accepts exactly useLink mode — useLink + temporaryName + currency set, validates successfully', () => {
    const result = friendFormSchema.safeParse({
      useLink: true,
      temporaryName: 'Bob',
      currency: '$',
      timeZone: 'UTC',
    })
    expect(result.success).toBe(true)
  })

  it('rejects 0 modes — none of peerAccountId/peerEmail/useLink set, fails superRefine', () => {
    const result = friendFormSchema.safeParse({
      currency: '$',
      timeZone: 'UTC',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0].message).toBe(
        'Select exactly one: a friend, an email, or a shareable link.',
      )
    }
  })

  it('rejects 2+ modes — peerAccountId and peerEmail both set, fails superRefine', () => {
    const result = friendFormSchema.safeParse({
      peerAccountId: 'some-account-id',
      peerEmail: 'friend@example.com',
      currency: '$',
      timeZone: 'UTC',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0].message).toBe(
        'Select exactly one: a friend, an email, or a shareable link.',
      )
    }
  })

  it('rejects 2+ modes — peerAccountId and useLink both set, fails superRefine', () => {
    const result = friendFormSchema.safeParse({
      peerAccountId: 'some-account-id',
      useLink: true,
      currency: '$',
      timeZone: 'UTC',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0].message).toBe(
        'Select exactly one: a friend, an email, or a shareable link.',
      )
    }
  })

  it('rejects 2+ modes — peerEmail and useLink both set, fails superRefine', () => {
    const result = friendFormSchema.safeParse({
      peerEmail: 'friend@example.com',
      useLink: true,
      currency: '$',
      timeZone: 'UTC',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0].message).toBe(
        'Select exactly one: a friend, an email, or a shareable link.',
      )
    }
  })

  it('rejects 3 modes — all three set, fails superRefine', () => {
    const result = friendFormSchema.safeParse({
      peerAccountId: 'some-account-id',
      peerEmail: 'friend@example.com',
      useLink: true,
      currency: '$',
      timeZone: 'UTC',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0].message).toBe(
        'Select exactly one: a friend, an email, or a shareable link.',
      )
    }
  })

  it('rejects invalid email format in peerEmail', () => {
    const result = friendFormSchema.safeParse({
      peerAccountId: 'some-account-id',
      peerEmail: 'not-an-email',
      currency: '$',
      timeZone: 'UTC',
    })
    expect(result.success).toBe(false)
  })

  it('accepts valid email format in peerEmail', () => {
    const result = friendFormSchema.safeParse({
      peerEmail: 'user@example.com',
      currency: '$',
      timeZone: 'UTC',
    })
    expect(result.success).toBe(true)
  })

  it('rejects empty temporaryName (min 1)', () => {
    const empty = friendFormSchema.safeParse({
      peerAccountId: 'some-account-id',
      currency: '$',
      timeZone: 'UTC',
      temporaryName: '',
    })
    expect(empty.success).toBe(false)

    const whitespace = friendFormSchema.safeParse({
      peerAccountId: 'some-account-id',
      currency: '$',
      timeZone: 'UTC',
      temporaryName: '   ',
    })
    expect(whitespace.success).toBe(false)
  })

  it('rejects temporaryName > 120 chars', () => {
    const result = friendFormSchema.safeParse({
      peerAccountId: 'some-account-id',
      currency: '$',
      timeZone: 'UTC',
      temporaryName: 'a'.repeat(121),
    })
    expect(result.success).toBe(false)
  })

  it('accepts temporaryName within limits', () => {
    const result = friendFormSchema.safeParse({
      peerAccountId: 'some-account-id',
      currency: '$',
      timeZone: 'UTC',
      temporaryName: 'Roommate',
    })
    expect(result.success).toBe(true)
  })

  it('useLink without temporaryName fails validation', () => {
    const result = friendFormSchema.safeParse({
      useLink: true,
      currency: '$',
      timeZone: 'UTC',
      temporaryName: '',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(
        result.error.issues.some(
          (i) =>
            i.path.includes('temporaryName') &&
            i.message === 'temporaryName is required for link invites',
        ),
      ).toBe(true)
    }
  })

  it('useLink with valid temporaryName passes validation', () => {
    const result = friendFormSchema.safeParse({
      useLink: true,
      currency: '$',
      timeZone: 'UTC',
      temporaryName: 'Bob',
    })
    expect(result.success).toBe(true)
  })

  it('peerEmail without temporaryName passes validation (email is auto-used as temp name)', () => {
    const result = friendFormSchema.safeParse({
      peerEmail: 'friend@example.com',
      currency: '$',
      timeZone: 'UTC',
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing currency (required field)', () => {
    const result = friendFormSchema.safeParse({
      peerAccountId: 'some-account-id',
    })
    expect(result.success).toBe(false)
  })

  it('accepts optional currencyCode and information', () => {
    const result = friendFormSchema.safeParse({
      peerAccountId: 'some-account-id',
      currency: '$',
      timeZone: 'UTC',
      currencyCode: 'USD',
      information: 'Notes',
    })
    expect(result.success).toBe(true)
  })
})

describe('Ledger conversion metadata (folded from ledger.test.ts)', () => {
  it('expenseFormInputSchema preserves conversion metadata through parse', () => {
    // The form schema no longer carries `originalAmount` — the typed
    // input amount lives in `amount`, and the conversion metadata is
    // the audit/display pair (`originalCurrency` + `conversionRate`).
    const raw = {
      title: 'Test expense',
      expenseDay: '2026-06-24',
      expenseTime: '12:00',
      expenseTimeZone: 'UTC',
      category: 'general',
      amount: 50,
      isMultiPayer: false,
      paidBySplitMode: 'EVENLY' as const,
      paidByList: [{ participant: 'lp-alice', shares: 50 }],
      paidFor: [
        { participant: 'lp-alice', shares: 25 },
        { participant: 'lp-bob', shares: 25 },
      ],
      splitMode: 'BY_AMOUNT' as const,
      originalCurrency: 'EUR',
      conversionRate: 0.85,
    }
    const result = expenseFormInputSchema.parse(raw)
    expect(result.originalCurrency).toBe('EUR')
    expect(result.conversionRate).toBe(0.85)
    expect(result.amount).toBe(50)
  })

  it('expenseFormInputSchema rejects BY_AMOUNT when shares do not sum to amount', () => {
    const raw = {
      title: 'Test',
      expenseDay: '2026-06-24',
      category: 'general',
      amount: 100,
      isMultiPayer: false,
      paidBySplitMode: 'EVENLY' as const,
      paidByList: [{ participant: 'lp-a', shares: 30 }],
      paidFor: [
        { participant: 'lp-a', shares: 30 },
        { participant: 'lp-b', shares: 30 },
        { participant: 'lp-c', shares: 30 },
      ],
      splitMode: 'BY_AMOUNT' as const,
    }
    expect(() => expenseFormInputSchema.parse(raw)).toThrow()
  })
})

describe('expenseFormInputSchema itemized minor-unit totals (#134)', () => {
  const itemizedBase = {
    ...baseInput,
    splitMode: 'ITEMIZED',
  }
  const evenRow = (participant = 'p0') => ({
    splitMode: 'EVENLY',
    paidFor: [{ participant, shares: 1 }],
  })

  it('saves visually equal totals like 0.10 + 0.20 = 0.30', () => {
    const result = expenseFormInputSchema.safeParse({
      ...itemizedBase,
      amount: 0.3,
      items: [
        { title: 'a', unitPrice: 0.1, quantity: 1, ...evenRow() },
        { title: 'b', unitPrice: 0.2, quantity: 1, ...evenRow() },
      ],
    })
    expect(result.success).toBe(true)
  })

  it('blocks a genuine one-cent excess with amountSum on items', () => {
    const result = expenseFormInputSchema.safeParse({
      ...itemizedBase,
      amount: 0.3,
      items: [
        { title: 'a', unitPrice: 0.2, quantity: 1, ...evenRow() },
        { title: 'b', unitPrice: 0.11, quantity: 1, ...evenRow() },
      ],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    expect(
      result.error.issues.some(
        (issue) =>
          issue.path.join('.') === 'items' && issue.message === 'amountSum',
      ),
    ).toBe(true)
  })

  it('matches save serialization with per-line rounding (quantity multiplier)', () => {
    // Each 0.07 line rounds to 7c; 3 lines = 21c. An amount of 0.20 (20c)
    // is a genuine 1c excess per line-serialization and must stay blocked.
    const blocked = expenseFormInputSchema.safeParse({
      ...itemizedBase,
      amount: 0.2,
      items: [{ title: 'a', unitPrice: 0.07, quantity: 3, ...evenRow() }],
    })
    expect(blocked.success).toBe(false)

    const ok = expenseFormInputSchema.safeParse({
      ...itemizedBase,
      amount: 0.21,
      items: [{ title: 'a', unitPrice: 0.07, quantity: 3, ...evenRow() }],
    })
    expect(ok.success).toBe(true)
  })

  it('uses the selected expense currency precision (JPY 0 digits, BHD 3 digits)', () => {
    const jpy = getCurrency('JPY')!
    const jpySchema = createExpenseFormInputSchema(jpy)
    expect(
      jpySchema.safeParse({
        ...itemizedBase,
        amount: 300,
        items: [
          { title: 'a', unitPrice: 100, quantity: 1, ...evenRow() },
          { title: 'b', unitPrice: 200, quantity: 1, ...evenRow() },
        ],
      }).success,
    ).toBe(true)
    const jpyExcess = jpySchema.safeParse({
      ...itemizedBase,
      amount: 300,
      items: [
        { title: 'a', unitPrice: 100, quantity: 1, ...evenRow() },
        { title: 'b', unitPrice: 201, quantity: 1, ...evenRow() },
      ],
    })
    expect(jpyExcess.success).toBe(false)

    const bhd = getCurrency('BHD')!
    const bhdSchema = createExpenseFormInputSchema(bhd)
    expect(
      bhdSchema.safeParse({
        ...itemizedBase,
        amount: 0.3,
        originalCurrency: 'BHD',
        items: [
          { title: 'a', unitPrice: 0.1, quantity: 1, ...evenRow() },
          { title: 'b', unitPrice: 0.2, quantity: 1, ...evenRow() },
        ],
      }).success,
    ).toBe(true)
    // 1 fils (0.001 BHD) excess is blocked.
    expect(
      bhdSchema.safeParse({
        ...itemizedBase,
        amount: 0.3,
        originalCurrency: 'BHD',
        items: [
          { title: 'a', unitPrice: 0.1, quantity: 1, ...evenRow() },
          { title: 'b', unitPrice: 0.201, quantity: 1, ...evenRow() },
        ],
      }).success,
    ).toBe(false)
  })

  it('resolves the selected expense currency from originalCurrency', () => {
    // Group fallback is USD (2 digits); the receipt switched the expense to
    // JPY (0 digits). 0.5 JPY rounds to 1 yen per line, so two lines = 2 yen.
    const usd = getCurrency('USD')!
    const schema = createExpenseFormInputSchema(usd)
    const result = schema.safeParse({
      ...itemizedBase,
      amount: 2,
      originalCurrency: 'JPY',
      items: [
        { title: 'a', unitPrice: 0.5, quantity: 1, ...evenRow() },
        { title: 'b', unitPrice: 0.5, quantity: 1, ...evenRow() },
      ],
    })
    expect(result.success).toBe(true)
  })

  it('does not report a remainder for float dust below one minor unit', () => {
    const result = expenseFormInputSchema.safeParse({
      ...itemizedBase,
      amount: 0.3,
      items: [
        { title: 'a', unitPrice: 0.1, quantity: 1, ...evenRow() },
        { title: 'b', unitPrice: 0.2, quantity: 1, ...evenRow() },
      ],
      itemizedRemainder: {
        allocationMode: 'CUSTOM',
        splitMode: 'BY_AMOUNT',
        paidFor: [{ participant: 'p0', shares: 0.01 }],
      },
    })
    // Minor-unit remainder is zero, so the stray remainder rows are ignored
    // rather than failing amountSum.
    expect(result.success).toBe(true)
  })
})

describe('fractional quantities (milli-units)', () => {
  const itemizedBase = {
    ...baseInput,
    splitMode: 'ITEMIZED',
  }
  const evenRow = (participant = 'p0') => ({
    splitMode: 'EVENLY',
    paidFor: [{ participant, shares: 1 }],
  })

  it('form accepts major-unit decimals and rejects a fourth decimal place', () => {
    const ok = expenseFormInputSchema.safeParse({
      ...itemizedBase,
      amount: 3.75,
      items: [{ title: 'Apples', unitPrice: 2.5, quantity: 1.5, ...evenRow() }],
    })
    expect(ok.success).toBe(true)

    const tooPrecise = expenseFormInputSchema.safeParse({
      ...itemizedBase,
      amount: 3.75,
      items: [
        { title: 'Apples', unitPrice: 2.5, quantity: 1.0001, ...evenRow() },
      ],
    })
    expect(tooPrecise.success).toBe(false)
    if (tooPrecise.success) return
    expect(
      tooPrecise.error.issues.some(
        (issue) => issue.message === 'itemQuantityMaxDecimals',
      ),
    ).toBe(true)
  })

  it('form rejects zero and negative quantities', () => {
    for (const quantity of [0, -1.5]) {
      const result = expenseFormInputSchema.safeParse({
        ...itemizedBase,
        amount: 3.75,
        items: [{ title: 'Apples', unitPrice: 2.5, quantity, ...evenRow() }],
      })
      expect(result.success).toBe(false)
      if (result.success) continue
      expect(
        result.error.issues.some(
          (issue) => issue.message === 'itemQuantityPositive',
        ),
      ).toBe(true)
    }
  })

  it('form flags a valid-looking line that rounds to zero minor units', () => {
    // $0.01 × 0.001 rounds to 0 minor units, which the API rejects with
    // amountNotZero. The form must flag it inline instead of failing on save.
    const result = expenseFormInputSchema.safeParse({
      ...itemizedBase,
      amount: 0.01,
      items: [
        { title: 'Spice', unitPrice: 0.01, quantity: 0.001, ...evenRow() },
      ],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    expect(
      result.error.issues.some((issue) => issue.message === 'amountNotZero'),
    ).toBe(true)
  })

  it('form reports a single issue for tiny over-precise quantities', () => {
    // 0.0001 is over-precise (itemQuantityMaxDecimals) and its line amount
    // rounds to zero minor units; the zero-amount guard must skip rows the
    // field refines already flag to avoid duplicate issues on one path.
    const result = expenseFormInputSchema.safeParse({
      ...itemizedBase,
      amount: 0.01,
      items: [
        { title: 'Dust', unitPrice: 0.01, quantity: 0.0001, ...evenRow() },
      ],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    const quantityIssues = result.error.issues.filter(
      (issue) => issue.path.join('.') === 'items.0.quantity',
    )
    expect(quantityIssues).toHaveLength(1)
    expect(quantityIssues[0]?.message).toBe('itemQuantityMaxDecimals')
  })

  it('api accepts stored milli-units with the scaled amount invariant', () => {
    // 1.5 units × 250 minor = 375 minor.
    const ok = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 375,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 375 }],
      items: [
        {
          title: 'Apples',
          unitPrice: 250,
          quantity: 1500,
          amount: 375,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
    })
    expect(ok.success).toBe(true)

    const wrongAmount = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 375,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 375 }],
      items: [
        {
          title: 'Apples',
          unitPrice: 250,
          quantity: 1500,
          amount: 250,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
    })
    expect(wrongAmount.success).toBe(false)
  })

  it('api rounds fractional line amounts once (2.375 × $19.99 → $47.48)', () => {
    const ok = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 4748,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 4748 }],
      items: [
        {
          title: 'Flour',
          unitPrice: 1999,
          quantity: 2375,
          amount: 4748,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
    })
    expect(ok.success).toBe(true)
  })

  it('flags pre-milli-unit payloads with the upgrade signal, not amountSum', () => {
    // Old client: 2 whole units at 1000 minor with the legacy amount.
    const legacy = expenseApiSchema.safeParse({
      ...baseApi,
      amount: 2000,
      splitMode: 'ITEMIZED',
      paidFor: [{ participant: 'p0', shares: 2000 }],
      items: [
        {
          title: 'Beer',
          unitPrice: 1000,
          quantity: 2,
          amount: 2000,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p0', shares: 1 }],
        },
      ],
    })
    expect(legacy.success).toBe(false)
    if (legacy.success) return
    const messages = legacy.error.issues.map((issue) => issue.message)
    expect(messages).toContain('clientUpgradeRequired')
    expect(messages).not.toContain('amountSum')
  })
})
