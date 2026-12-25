import {
  getBalances,
  getCurrencyBalanceSummaries,
  getDirectSettlementsByCurrency,
  getExpenseObligations,
  getPublicBalances,
  getSuggestedSettlements,
} from './balances'
import { getTotalGroupSpending, type TotalsExpense } from './totals'

type BalancesExpense = Parameters<typeof getBalances>[0][number]

const defaultPaidByList = (payerId: string, payerName: string) => [
  { participant: { id: payerId, name: payerName }, shares: 1 },
]

const makeExpense = (overrides: Partial<BalancesExpense>): BalancesExpense =>
  ({
    id: 'e1',
    expenseDate: new Date('2025-01-01T00:00:00.000Z'),
    title: 'Dinner',
    amount: 0,
    splitMode: 'EVENLY',
    createdAt: new Date('2025-01-01T00:00:00.000Z'),
    recurrenceRule: null,
    category: null,
    paidBySplitMode: 'EVENLY',
    paidByList: defaultPaidByList('p0', 'P0'),
    paidFor: [
      {
        participant: { id: 'p0', name: 'P0' },
        shares: 1,
      },
    ],
    documentCount: 0,
    ...overrides,
  }) as BalancesExpense

describe('getBalances', () => {
  it('avoids negative zeros', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 0,
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [{ participant: { id: 'p0', name: 'P0' }, shares: 1 }],
      }),
    ]

    const balances = getBalances(expenses)

    expect(Object.is(balances.p0.paid, -0)).toBe(false)
    expect(Object.is(balances.p0.paidFor, -0)).toBe(false)
    expect(Object.is(balances.p0.total, -0)).toBe(false)
  })

  it('handles empty expense list', () => {
    expect(getBalances([])).toEqual({})
  })

  it('single expense, single participant', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 123,
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [{ participant: { id: 'p0', name: 'P0' }, shares: 1 }],
      }),
    ]

    expect(getBalances(expenses)).toEqual({
      p0: { paid: 123, paidFor: 123, total: 0 },
    })
  })

  it('evenly splits expenses', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 100,
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // Global distributeRemainder seed=0: equal fracs → p0 first by id
    expect(balances.p0).toEqual({ paid: 100, paidFor: 34, total: 66 })
    expect(balances.p1).toEqual({ paid: 0, paidFor: 33, total: -33 })
    expect(balances.p2).toEqual({ paid: 0, paidFor: 33, total: -33 })

    const net = Object.values(balances).reduce((sum, b) => sum + b.total, 0)
    expect(net).toBe(0)
  })

  it('splits BY_SHARES proportionally', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 600,
        splitMode: 'BY_SHARES',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 2 },
          { participant: { id: 'p2', name: 'P2' }, shares: 3 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    expect(balances.p0).toEqual({ paid: 600, paidFor: 100, total: 500 })
    expect(balances.p1).toEqual({ paid: 0, paidFor: 200, total: -200 })
    expect(balances.p2).toEqual({ paid: 0, paidFor: 300, total: -300 })
  })

  it('splits BY_PERCENTAGE using basis points', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 250,
        splitMode: 'BY_PERCENTAGE',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 2000 },
          { participant: { id: 'p1', name: 'P1' }, shares: 3000 },
          { participant: { id: 'p2', name: 'P2' }, shares: 5000 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    expect(balances.p0).toEqual({ paid: 250, paidFor: 50, total: 200 })
    expect(balances.p1).toEqual({ paid: 0, paidFor: 75, total: -75 })
    expect(balances.p2).toEqual({ paid: 0, paidFor: 125, total: -125 })
  })

  it('splits BY_AMOUNT literally and assigns residual to payer', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 101,
        splitMode: 'BY_AMOUNT',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 10 },
          { participant: { id: 'p1', name: 'P1' }, shares: 10 },
          { participant: { id: 'p2', name: 'P2' }, shares: 10 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // BY_AMOUNT is literal cents; residual 71 goes to primary payer p0
    expect(balances.p0).toEqual({ paid: 101, paidFor: 81, total: 20 })
    expect(balances.p1).toEqual({ paid: 0, paidFor: 10, total: -10 })
    expect(balances.p2).toEqual({ paid: 0, paidFor: 10, total: -10 })
  })

  it('handles rounding correctly', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 100, // 100 / 3 = 33.333...
        splitMode: 'EVENLY',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
      makeExpense({
        id: 'e2',
        amount: 77, // 77 / 3 = 25.666...
        splitMode: 'EVENLY',
        paidByList: defaultPaidByList('p1', 'P1'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
      makeExpense({
        id: 'e3',
        amount: 99, // 99 / 7 = 14.142857...
        splitMode: 'BY_SHARES',
        paidByList: defaultPaidByList('p2', 'P2'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 2 },
          { participant: { id: 'p1', name: 'P1' }, shares: 3 },
          { participant: { id: 'p2', name: 'P2' }, shares: 2 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // Verify all values are integers (rounded)
    expect(Number.isInteger(balances.p0.paid)).toBe(true)
    expect(Number.isInteger(balances.p0.paidFor)).toBe(true)
    expect(Number.isInteger(balances.p0.total)).toBe(true)
    expect(Number.isInteger(balances.p1.paid)).toBe(true)
    expect(Number.isInteger(balances.p1.paidFor)).toBe(true)
    expect(Number.isInteger(balances.p1.total)).toBe(true)
    expect(Number.isInteger(balances.p2.paid)).toBe(true)
    expect(Number.isInteger(balances.p2.paidFor)).toBe(true)
    expect(Number.isInteger(balances.p2.total)).toBe(true)

    // Global accumulation: Σ total === 0 exactly
    const netTotal = Object.values(balances).reduce(
      (sum, b) => sum + b.total,
      0,
    )
    expect(netTotal).toBe(0)

    // Verify no negative zeros
    expect(Object.is(balances.p0.paid, -0)).toBe(false)
    expect(Object.is(balances.p0.paidFor, -0)).toBe(false)
    expect(Object.is(balances.p0.total, -0)).toBe(false)
  })

  it('handles multiple participants with mixed expenses', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 120,
        splitMode: 'EVENLY',
        paidByList: defaultPaidByList('p0', 'Alice'),
        paidFor: [
          { participant: { id: 'p0', name: 'Alice' }, shares: 1 },
          { participant: { id: 'p1', name: 'Bob' }, shares: 1 },
          { participant: { id: 'p2', name: 'Carol' }, shares: 1 },
        ],
      }),
      makeExpense({
        id: 'e2',
        amount: 600,
        splitMode: 'BY_SHARES',
        paidByList: defaultPaidByList('p1', 'Bob'),
        paidFor: [
          { participant: { id: 'p0', name: 'Alice' }, shares: 1 },
          { participant: { id: 'p1', name: 'Bob' }, shares: 2 },
          { participant: { id: 'p2', name: 'Carol' }, shares: 3 },
        ],
      }),
      makeExpense({
        id: 'e3',
        amount: 200,
        splitMode: 'BY_PERCENTAGE',
        paidByList: defaultPaidByList('p2', 'Carol'),
        paidFor: [
          { participant: { id: 'p0', name: 'Alice' }, shares: 5000 }, // 50%
          { participant: { id: 'p1', name: 'Bob' }, shares: 3000 }, // 30%
          { participant: { id: 'p2', name: 'Carol' }, shares: 2000 }, // 20%
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // Alice: paid 120, owes (40 + 100 + 100) = 240, total = 120 - 240 = -120
    expect(balances.p0.paid).toBe(120)
    expect(balances.p0.paidFor).toBe(240)
    expect(balances.p0.total).toBe(-120)

    // Bob: paid 600, owes (40 + 200 + 60) = 300, total = 600 - 300 = 300
    expect(balances.p1.paid).toBe(600)
    expect(balances.p1.paidFor).toBe(300)
    expect(balances.p1.total).toBe(300)

    // Carol: paid 200, owes (40 + 300 + 40) = 380, total = 200 - 380 = -180
    expect(balances.p2.paid).toBe(200)
    expect(balances.p2.paidFor).toBe(380)
    expect(balances.p2.total).toBe(-180)

    // Verify sum of totals = 0 exactly
    const netTotal = Object.values(balances).reduce(
      (sum, b) => sum + b.total,
      0,
    )
    expect(netTotal).toBe(0)
  })

  it('handles BY_AMOUNT with one participant having 0 shares', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 100,
        splitMode: 'BY_AMOUNT',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 0 },
          { participant: { id: 'p1', name: 'P1' }, shares: 10 },
          { participant: { id: 'p2', name: 'P2' }, shares: 10 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // Literal 0/10/10; residual 80 goes to primary payer p0
    expect(balances.p0).toEqual({ paid: 100, paidFor: 80, total: 20 })
    expect(balances.p1).toEqual({ paid: 0, paidFor: 10, total: -10 })
    expect(balances.p2).toEqual({ paid: 0, paidFor: 10, total: -10 })
  })

  it('handles BY_PERCENTAGE where percentages do not sum to 10000 (fractional-part distribution)', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 10000,
        splitMode: 'BY_PERCENTAGE',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 2000 }, // 20%
          { participant: { id: 'p1', name: 'P1' }, shares: 3000 }, // 30%
          { participant: { id: 'p2', name: 'P2' }, shares: 3000 }, // 30%
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // Exact: 2000/3000/3000; residual 2000 distributed by fractional-part (all 0)
    // seed 0 → id order p0,p1,p2 → 2667/3667/3666
    expect(balances.p0).toEqual({ paid: 10000, paidFor: 2667, total: 7333 })
    expect(balances.p1).toEqual({ paid: 0, paidFor: 3667, total: -3667 })
    expect(balances.p2).toEqual({ paid: 0, paidFor: 3666, total: -3666 })
    const net = Object.values(balances).reduce((s, b) => s + b.total, 0)
    expect(net).toBe(0)
  })

  it('handles expense where payer is not in paidFor', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 150,
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // p0 paid 150 but is not in paidFor, so paidFor = 0
    expect(balances.p0).toEqual({ paid: 150, paidFor: 0, total: 150 })
    // p1 and p2 split the expense evenly (75 each)
    expect(balances.p1).toEqual({ paid: 0, paidFor: 75, total: -75 })
    expect(balances.p2).toEqual({ paid: 0, paidFor: 75, total: -75 })
  })

  it('handles float/decimal amounts correctly with rounding', () => {
    // Simulate amounts that would result in float division
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 33, // 33 / 3 = 11 exactly
        splitMode: 'EVENLY',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
      makeExpense({
        id: 'e2',
        amount: 10, // 10 / 3 = 3.333...
        splitMode: 'EVENLY',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // Verify all values are integers (rounded)
    expect(Number.isInteger(balances.p0.paid)).toBe(true)
    expect(Number.isInteger(balances.p0.paidFor)).toBe(true)
    expect(Number.isInteger(balances.p0.total)).toBe(true)
    expect(Number.isInteger(balances.p1.paid)).toBe(true)
    expect(Number.isInteger(balances.p1.paidFor)).toBe(true)
    expect(Number.isInteger(balances.p1.total)).toBe(true)
    expect(Number.isInteger(balances.p2.paid)).toBe(true)
    expect(Number.isInteger(balances.p2.paidFor)).toBe(true)
    expect(Number.isInteger(balances.p2.total)).toBe(true)

    // Verify no negative zeros
    expect(Object.is(balances.p0.paid, -0)).toBe(false)
    expect(Object.is(balances.p0.paidFor, -0)).toBe(false)
    expect(Object.is(balances.p0.total, -0)).toBe(false)
  })

  it('handles repeated participant IDs in paidFor array', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 100,
        splitMode: 'EVENLY',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p0', name: 'P0' }, shares: 1 }, // Duplicate
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // p0 appears twice → accumulates 2×(100/3); remainder seed 0
    expect(balances.p0.paid).toBe(100)
    expect(balances.p0.paidFor + balances.p1.paidFor).toBe(100)
    expect(balances.p0.paidFor).toBe(67)
    expect(balances.p1.paid).toBe(0)
    expect(balances.p1.paidFor).toBe(33)
  })

  // ---------------------------------------------------------------------------
  // Multi-payer tests (Phase 1: paidByList replaces single paidBy)
  // ---------------------------------------------------------------------------

  it('multi-payer EVENLY splits a 2-payer expense between both payers', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 200,
        paidBySplitMode: 'EVENLY',
        paidByList: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
        ],
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // p0 and p1 each paid 100; paidFor 67/67/66 (seed 0)
    expect(balances.p0).toEqual({ paid: 100, paidFor: 67, total: 33 })
    expect(balances.p1).toEqual({ paid: 100, paidFor: 67, total: 33 })
    expect(balances.p2).toEqual({ paid: 0, paidFor: 66, total: -66 })
  })

  it('multi-payer 3-payer EVENLY assigns equal portions and full group nets to zero', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 300,
        paidBySplitMode: 'EVENLY',
        paidByList: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // Each paid 100, each owes 100, each net = 0
    expect(balances.p0).toEqual({ paid: 100, paidFor: 100, total: 0 })
    expect(balances.p1).toEqual({ paid: 100, paidFor: 100, total: 0 })
    expect(balances.p2).toEqual({ paid: 100, paidFor: 100, total: 0 })
  })

  it('multi-payer BY_SHARES weights payer distribution by shares', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 600,
        paidBySplitMode: 'BY_SHARES',
        paidByList: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 2 },
        ],
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // p0 paid (1/3)*600 = 200, p1 paid (2/3)*600 = 400
    expect(balances.p0).toEqual({ paid: 200, paidFor: 200, total: 0 })
    expect(balances.p1).toEqual({ paid: 400, paidFor: 200, total: 200 })
    // p2 owes 200, gets nothing
    expect(balances.p2).toEqual({ paid: 0, paidFor: 200, total: -200 })
  })

  it('multi-payer BY_PERCENTAGE honors basis points', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 25000,
        paidBySplitMode: 'BY_PERCENTAGE',
        splitMode: 'BY_PERCENTAGE',
        paidByList: [
          { participant: { id: 'p0', name: 'P0' }, shares: 4000 }, // 40%
          { participant: { id: 'p1', name: 'P1' }, shares: 6000 }, // 60%
        ],
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 5000 }, // 50%
          { participant: { id: 'p1', name: 'P1' }, shares: 3000 }, // 30%
          { participant: { id: 'p2', name: 'P2' }, shares: 2000 }, // 20%
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // p0 paid (40%)*25000 = 10000, owes (50%)*25000 = 12500
    expect(balances.p0).toEqual({ paid: 10000, paidFor: 12500, total: -2500 })
    // p1 paid (60%)*25000 = 15000, owes (30%)*25000 = 7500
    expect(balances.p1).toEqual({ paid: 15000, paidFor: 7500, total: 7500 })
    // p2 paid nothing, owes (20%)*25000 = 5000
    expect(balances.p2).toEqual({ paid: 0, paidFor: 5000, total: -5000 })
  })

  it('multi-payer BY_AMOUNT distributes the literal amount and assigns residual to primary payer', () => {
    // 101 split as 10/10/10 — residual 71 goes to primary payer p0 on both sides
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 101,
        paidBySplitMode: 'BY_AMOUNT',
        splitMode: 'BY_AMOUNT',
        paidByList: [
          { participant: { id: 'p0', name: 'P0' }, shares: 10 },
          { participant: { id: 'p1', name: 'P1' }, shares: 10 },
          { participant: { id: 'p2', name: 'P2' }, shares: 10 },
        ],
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 10 },
          { participant: { id: 'p1', name: 'P1' }, shares: 10 },
          { participant: { id: 'p2', name: 'P2' }, shares: 10 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    expect(balances.p0).toEqual({ paid: 81, paidFor: 81, total: 0 })
    expect(balances.p1).toEqual({ paid: 10, paidFor: 10, total: 0 })
    expect(balances.p2).toEqual({ paid: 10, paidFor: 10, total: 0 })
  })

  it("multi-payer single-payer migration: legacy shape (paidBySplitMode=BY_AMOUNT with shares=amount) collapses to today's formula", () => {
    // Migration seed contract: backfilled rows have shares=amount in BY_AMOUNT
    // mode. The balance result must match today\'s single-payer math exactly.
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 150,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: { id: 'p0', name: 'P0' }, shares: 150 }],
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // p0 paid 150 (the entire amount), owes 75 → net +75
    expect(balances.p0).toEqual({ paid: 150, paidFor: 75, total: 75 })
    expect(balances.p1).toEqual({ paid: 0, paidFor: 75, total: -75 })
  })

  it('multi-payer 2-payer + settlement leaves the group with a zero public balance', () => {
    // Two payers on an expense, with a 3-person split. The full pipeline
    // (getBalances -> suggested settlements -> public) must net to zero.
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 200,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        paidByList: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
        ],
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
      makeExpense({
        id: 'e2',
        amount: 67,
        splitMode: 'EVENLY',
        paidByList: defaultPaidByList('p2', 'P2'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
    ]

    const balances = getBalances(expenses)
    const suggestedSettlements = getSuggestedSettlements(balances)
    const publicBalances = getPublicBalances(suggestedSettlements)

    // Global accumulation: paidFor exact 200/3 + 67/3 each → 89 each
    expect(balances.p0.paid).toBe(100)
    expect(balances.p0.paidFor).toBe(89)
    expect(balances.p1.paid).toBe(100)
    expect(balances.p1.paidFor).toBe(89)
    expect(balances.p2.paid).toBe(67)
    expect(balances.p2.paidFor).toBe(89)

    const publicNet = Object.values(publicBalances).reduce(
      (sum, b) => sum + b.total,
      0,
    )
    expect(publicNet).toBe(0)
  })

  // ---------------------------------------------------------------------------
  // Phase 1b: paidByList shares are in originalCurrency when set; the
  // payer's `paid` is converted to ledger currency via conversionRate.
  // ---------------------------------------------------------------------------

  it('cross-currency BY_AMOUNT: $100 USD split $70/$30 on a EUR group converts via 0.92', () => {
    // Expense group EUR, paid USD $100. The schema invariant is
    //   paidByList.shares ∈ USD cents, Σ shares = originalAmount = 10000
    //   paidFor.shares ∈ EUR cents, Σ shares = amount = 9200
    // Per-payer paid is the share converted at conversionRate:
    //   p1.paid = round(7000 * 0.92) = 6440
    //   p2.paid = round(3000 * 0.92) = 2760
    //   Σ paid = 9200 = amount
    // Per-payer paidFor splits amount (group currency), 4600 each.
    //   p1.total = 6440 - 4600 = +1840
    //   p2.total = 2760 - 4600 = -1840
    //   Net = 0 ✓
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 9200,
        originalAmount: 10000,
        originalCurrency: 'USD',
        conversionRate: 0.92,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [
          { participant: { id: 'p1', name: 'Alice' }, shares: 7000 },
          { participant: { id: 'p2', name: 'Bob' }, shares: 3000 },
        ],
        paidFor: [
          { participant: { id: 'p1', name: 'Alice' }, shares: 4600 },
          { participant: { id: 'p2', name: 'Bob' }, shares: 4600 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    expect(balances.p1.paid).toBe(Math.round(7000 * 0.92))
    expect(balances.p2.paid).toBe(Math.round(3000 * 0.92))
    expect(balances.p1.paidFor).toBe(4600)
    expect(balances.p2.paidFor).toBe(4600)
    expect(balances.p1.total).toBe(Math.round(7000 * 0.92) - 4600)
    expect(balances.p2.total).toBe(Math.round(3000 * 0.92) - 4600)

    const sumPaid = balances.p1.paid + balances.p2.paid
    expect(sumPaid).toBe(9200)
    const netTotal = balances.p1.total + balances.p2.total
    expect(netTotal).toBe(0)
  })

  it('cross-currency BY_PERCENTAGE: 50/50 of $100 USD on a EUR group converts via 0.92', () => {
    // 50/50 split in basis points (5000 / 5000 = 10000). Each payer
    // receives 50% of $100 = $50 = 5000 USD cents → round(5000 * 0.92)
    // = 4600 EUR cents.
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 9200,
        originalAmount: 10000,
        originalCurrency: 'USD',
        conversionRate: 0.92,
        paidBySplitMode: 'BY_PERCENTAGE',
        paidByList: [
          { participant: { id: 'p1', name: 'Alice' }, shares: 5000 },
          { participant: { id: 'p2', name: 'Bob' }, shares: 5000 },
        ],
        paidFor: [
          { participant: { id: 'p1', name: 'Alice' }, shares: 4600 },
          { participant: { id: 'p2', name: 'Bob' }, shares: 4600 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    expect(balances.p1.paid).toBe(Math.round(5000 * 0.92))
    expect(balances.p2.paid).toBe(Math.round(5000 * 0.92))
    expect(balances.p1.paidFor).toBe(4600)
    expect(balances.p2.paidFor).toBe(4600)

    const sumPaid = balances.p1.paid + balances.p2.paid
    expect(sumPaid).toBe(9200)
  })

  // ---------------------------------------------------------------------------
  // ITEMIZED split mode tests (Phase 2: shares are exact cents)
  // ---------------------------------------------------------------------------

  it('ITEMIZED expense produces correct per-participant balances', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 1000,
        splitMode: 'ITEMIZED',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 300 },
          { participant: { id: 'p1', name: 'P1' }, shares: 200 },
          { participant: { id: 'p2', name: 'P2' }, shares: 500 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    expect(balances.p0).toEqual({ paid: 1000, paidFor: 300, total: 700 })
    expect(balances.p1).toEqual({ paid: 0, paidFor: 200, total: -200 })
    expect(balances.p2).toEqual({ paid: 0, paidFor: 500, total: -500 })
    const net = Object.values(balances).reduce((s, b) => s + b.total, 0)
    expect(net).toBe(0)
  })

  it('mixed EVENLY and ITEMIZED expenses sum correctly', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 600,
        splitMode: 'EVENLY',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
      makeExpense({
        id: 'e2',
        amount: 1000,
        splitMode: 'ITEMIZED',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 300 },
          { participant: { id: 'p1', name: 'P1' }, shares: 200 },
          { participant: { id: 'p2', name: 'P2' }, shares: 500 },
        ],
      }),
    ]

    const balances = getBalances(expenses)

    // EVENLY: each owes 200; ITEMIZED: p0 owes 300, p1 owes 200, p2 owes 500
    // p0 paid 1600, owes 200 + 300 = 500, total = 1100
    // p1 paid 0, owes 200 + 200 = 400, total = -400
    // p2 paid 0, owes 200 + 500 = 700, total = -700
    expect(balances.p0).toEqual({ paid: 1600, paidFor: 500, total: 1100 })
    expect(balances.p1).toEqual({ paid: 0, paidFor: 400, total: -400 })
    expect(balances.p2).toEqual({ paid: 0, paidFor: 700, total: -700 })
    const net = Object.values(balances).reduce((s, b) => s + b.total, 0)
    expect(net).toBe(0)
  })

  it('cross-currency leaves single-currency (no originalCurrency) behavior untouched', () => {
    // Regression guard: when originalCurrency is absent the payer
    // division must still operate on `amount` directly (no conversion).
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 100,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [
          { participant: { id: 'p0', name: 'P0' }, shares: 40 },
          { participant: { id: 'p1', name: 'P1' }, shares: 60 },
        ],
        paidFor: [{ participant: { id: 'p0', name: 'P0' }, shares: 1 }],
      }),
    ]

    const balances = getBalances(expenses)
    expect(balances.p0.paid).toBe(40)
    expect(balances.p1.paid).toBe(60)
  })

  it('cross-currency single-payer BY_AMOUNT: MKD group, EUR 10, single row with shares=1000 converts payer amount to MKD', () => {
    const mkdConversionRate = 61
    const mkdAmount = Math.round(1000 * mkdConversionRate)
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: mkdAmount,
        originalAmount: 1000,
        originalCurrency: 'EUR',
        conversionRate: mkdConversionRate,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: { id: 'p0', name: 'P0' }, shares: 1000 }],
        paidFor: [{ participant: { id: 'p0', name: 'P0' }, shares: mkdAmount }],
      }),
    ]
    const balances = getBalances(expenses)
    expect(balances.p0.paid).toBe(mkdAmount)
    expect(balances.p0.paidFor).toBe(mkdAmount)
    expect(balances.p0.total).toBe(0)
  })

  it('cross-currency 2-payer BY_AMOUNT: MKD group, EUR 10, 50/50 split', () => {
    const mkdConversionRate = 61
    const mkdAmount = Math.round(1000 * mkdConversionRate)
    const eachMkd = mkdAmount / 2
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: mkdAmount,
        originalAmount: 1000,
        originalCurrency: 'EUR',
        conversionRate: mkdConversionRate,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [
          { participant: { id: 'p0', name: 'P0' }, shares: 500 },
          { participant: { id: 'p1', name: 'P1' }, shares: 500 },
        ],
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: eachMkd },
          { participant: { id: 'p1', name: 'P1' }, shares: eachMkd },
        ],
      }),
    ]
    const balances = getBalances(expenses)
    expect(balances.p0.paid).toBe(Math.round(500 * mkdConversionRate))
    expect(balances.p1.paid).toBe(Math.round(500 * mkdConversionRate))
    expect(balances.p0.paidFor).toBe(eachMkd)
    expect(balances.p1.paidFor).toBe(eachMkd)
    expect(balances.p0.total + balances.p1.total).toBe(0)
  })

  it('multi-payer cross-currency BY_PERCENTAGE: 50/50 of EUR 10 on MKD group', () => {
    const mkdConversionRate = 61
    const mkdAmount = Math.round(1000 * mkdConversionRate)
    const eachMkd = mkdAmount / 2
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: mkdAmount,
        originalAmount: 1000,
        originalCurrency: 'EUR',
        conversionRate: mkdConversionRate,
        paidBySplitMode: 'BY_PERCENTAGE',
        paidByList: [
          { participant: { id: 'p0', name: 'P0' }, shares: 5000 },
          { participant: { id: 'p1', name: 'P1' }, shares: 5000 },
        ],
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: eachMkd },
          { participant: { id: 'p1', name: 'P1' }, shares: eachMkd },
        ],
      }),
    ]
    const balances = getBalances(expenses)
    expect(balances.p0.paid).toBe(Math.round((5000 / 10000) * mkdAmount))
    expect(balances.p1.paid).toBe(Math.round((5000 / 10000) * mkdAmount))
    expect(balances.p0.total + balances.p1.total).toBe(0)
  })

  // ---------------------------------------------------------------------------
  // Global accumulation: zero cross-expense drift
  // ---------------------------------------------------------------------------

  it('3 × $1 EVENLY/3 → cumulative 100/100/100 (zero cross-expense drift)', () => {
    const paidFor = [
      { participant: { id: 'p0', name: 'P0' }, shares: 1 },
      { participant: { id: 'p1', name: 'P1' }, shares: 1 },
      { participant: { id: 'p2', name: 'P2' }, shares: 1 },
    ]
    const expenses: BalancesExpense[] = [1, 2, 3].map((i) =>
      makeExpense({
        id: `e${i}`,
        amount: 100,
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor,
      }),
    )

    const balances = getBalances(expenses)
    expect(balances.p0.paidFor).toBe(100)
    expect(balances.p1.paidFor).toBe(100)
    expect(balances.p2.paidFor).toBe(100)
    expect(
      balances.p0.paidFor + balances.p1.paidFor + balances.p2.paidFor,
    ).toBe(300)
  })

  it('$100 + $20 EVENLY/3 → cumulative 4000/4000/4000', () => {
    const paidFor = [
      { participant: { id: 'p0', name: 'P0' }, shares: 1 },
      { participant: { id: 'p1', name: 'P1' }, shares: 1 },
      { participant: { id: 'p2', name: 'P2' }, shares: 1 },
    ]
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 10000,
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor,
      }),
      makeExpense({
        id: 'e2',
        amount: 2000,
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor,
      }),
    ]

    const balances = getBalances(expenses)
    expect(balances.p0.paidFor).toBe(4000)
    expect(balances.p1.paidFor).toBe(4000)
    expect(balances.p2.paidFor).toBe(4000)
  })

  it('10 × $1 EVENLY/3 → single global distribution, not 10× per-expense', () => {
    const paidFor = [
      { participant: { id: 'p0', name: 'P0' }, shares: 1 },
      { participant: { id: 'p1', name: 'P1' }, shares: 1 },
      { participant: { id: 'p2', name: 'P2' }, shares: 1 },
    ]
    const expenses: BalancesExpense[] = Array.from({ length: 10 }, (_, i) =>
      makeExpense({
        id: `e${i}`,
        amount: 100,
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor,
      }),
    )

    const balances = getBalances(expenses)
    // 10 × 100/3 = 333.333… each → 333/333/334 or similar, sum 1000
    // Not 10 × per-expense (which would bias one participant by +10¢)
    expect(
      balances.p0.paidFor + balances.p1.paidFor + balances.p2.paidFor,
    ).toBe(1000)
    const paidFors = [
      balances.p0.paidFor,
      balances.p1.paidFor,
      balances.p2.paidFor,
    ].sort((a, b) => a - b)
    // Max spread is 1¢ under global distribution
    expect(paidFors[2] - paidFors[0]).toBeLessThanOrEqual(1)
    expect(paidFors).toEqual([333, 333, 334])
  })

  it('cross-currency multi-expense → Σ paid === Σ amount exactly', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 9200,
        originalAmount: 10000,
        originalCurrency: 'USD',
        conversionRate: 0.92,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [
          { participant: { id: 'p0', name: 'P0' }, shares: 7000 },
          { participant: { id: 'p1', name: 'P1' }, shares: 3000 },
        ],
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 4600 },
          { participant: { id: 'p1', name: 'P1' }, shares: 4600 },
        ],
      }),
      makeExpense({
        id: 'e2',
        amount: 4600,
        originalAmount: 5000,
        originalCurrency: 'USD',
        conversionRate: 0.92,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [
          { participant: { id: 'p0', name: 'P0' }, shares: 2500 },
          { participant: { id: 'p1', name: 'P1' }, shares: 2500 },
        ],
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 2300 },
          { participant: { id: 'p1', name: 'P1' }, shares: 2300 },
        ],
      }),
    ]

    const balances = getBalances(expenses)
    const totalAmount = expenses.reduce((s, e) => s + e.amount, 0)
    const sumPaid = Object.values(balances).reduce((s, b) => s + b.paid, 0)
    const sumPaidFor = Object.values(balances).reduce(
      (s, b) => s + b.paidFor,
      0,
    )
    expect(sumPaid).toBe(totalAmount)
    expect(sumPaidFor).toBe(totalAmount)
  })

  it('balance sum invariant — Σ paidFor === Σ amount and Σ paid === Σ amount', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 100,
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
      makeExpense({
        id: 'e2',
        amount: 77,
        splitMode: 'BY_SHARES',
        paidByList: defaultPaidByList('p1', 'P1'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 2 },
          { participant: { id: 'p1', name: 'P1' }, shares: 3 },
        ],
      }),
      makeExpense({
        id: 'e3',
        amount: 50,
        splitMode: 'BY_AMOUNT',
        paidByList: defaultPaidByList('p2', 'P2'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 20 },
          { participant: { id: 'p1', name: 'P1' }, shares: 30 },
        ],
      }),
    ]

    const balances = getBalances(expenses)
    const totalAmount = expenses.reduce((s, e) => s + e.amount, 0)
    const sumPaid = Object.values(balances).reduce((s, b) => s + b.paid, 0)
    const sumPaidFor = Object.values(balances).reduce(
      (s, b) => s + b.paidFor,
      0,
    )
    expect(sumPaid).toBe(totalAmount)
    expect(sumPaidFor).toBe(totalAmount)
    expect(Object.values(balances).reduce((s, b) => s + b.total, 0)).toBe(0)
  })
})

describe('getCurrencyBalanceSummaries', () => {
  it('keeps group and converted expenses in separate actionable currencies', () => {
    const summaries = getCurrencyBalanceSummaries(
      [
        makeExpense({
          id: 'usd',
          amount: 9200,
          originalAmount: 10000,
          originalCurrency: 'USD',
          conversionRate: 0.92,
          paidByList: defaultPaidByList('p0', 'P0'),
          paidFor: [{ participant: { id: 'p1', name: 'P1' }, shares: 1 }],
        }),
        makeExpense({
          id: 'eur',
          amount: 5000,
          paidByList: defaultPaidByList('p1', 'P1'),
          paidFor: [{ participant: { id: 'p0', name: 'P0' }, shares: 1 }],
        }),
      ],
      'EUR',
    )

    expect(summaries).toEqual([
      {
        currencyCode: 'USD',
        balances: {
          p0: { paid: 10000, paidFor: 0, total: 10000 },
          p1: { paid: 0, paidFor: 10000, total: -10000 },
        },
        suggestedSettlements: [{ from: 'p1', to: 'p0', amount: 10000 }],
      },
      {
        currencyCode: 'EUR',
        balances: {
          p1: { paid: 5000, paidFor: 0, total: 5000 },
          p0: { paid: 0, paidFor: 5000, total: -5000 },
        },
        suggestedSettlements: [{ from: 'p0', to: 'p1', amount: 5000 }],
      },
    ])
  })

  it('does not pollute built-in objects for prototype-like currency codes', () => {
    const targets = [
      Object.prototype,
      Object,
      Object.prototype.toString,
      Object.prototype.valueOf,
    ]
    const pollutedKeys = ['p0', 'p1']
    try {
      for (const currencyCode of [
        '__proto__',
        'constructor',
        'toString',
        'valueOf',
      ]) {
        const expense = makeExpense({
          amount: 10000,
          originalAmount: 10000,
          originalCurrency: currencyCode,
          conversionRate: 1,
          paidByList: defaultPaidByList('p0', 'P0'),
          paidFor: [{ participant: { id: 'p1', name: 'P1' }, shares: 1 }],
        })

        const summaries = getCurrencyBalanceSummaries([expense], 'EUR')
        expect(summaries).toHaveLength(1)
        expect(summaries[0]!.currencyCode).toBe(currencyCode)
        expect(summaries[0]!.balances.p0?.paid).toBe(10000)
        expect(Object.hasOwn(summaries[0]!.balances, 'p1')).toBe(true)
        expect(summaries[0]!.suggestedSettlements).toEqual([
          { from: 'p1', to: 'p0', amount: 10000 },
        ])

        const direct = getDirectSettlementsByCurrency([expense], 'EUR')
        expect(Object.hasOwn(direct, currencyCode)).toBe(true)
        expect(direct[currencyCode]).toEqual([
          { from: 'p1', to: 'p0', amount: 10000 },
        ])

        for (const target of targets) {
          for (const key of pollutedKeys) {
            expect(Object.hasOwn(target, key)).toBe(false)
          }
        }
      }
    } finally {
      for (const target of targets) {
        for (const key of pollutedKeys) {
          Reflect.deleteProperty(target, key)
        }
      }
    }
  })

  it('uses native item amounts for converted itemized expenses', () => {
    const [summary] = getCurrencyBalanceSummaries(
      [
        makeExpense({
          amount: 1800,
          originalAmount: 2000,
          originalCurrency: 'USD',
          conversionRate: 0.9,
          splitMode: 'ITEMIZED',
          paidByList: defaultPaidByList('p0', 'P0'),
          paidFor: [
            { participant: { id: 'p0', name: 'P0' }, shares: 1000 },
            { participant: { id: 'p1', name: 'P1' }, shares: 1000 },
          ],
          items: [
            {
              amount: 2000,
              splitMode: 'EVENLY',
              paidFor: [
                { participant: 'p0', shares: 1 },
                { participant: 'p1', shares: 1 },
              ],
            },
          ],
        }),
      ],
      'EUR',
    )

    expect(summary.currencyCode).toBe('USD')
    expect(summary.suggestedSettlements).toEqual([
      { from: 'p1', to: 'p0', amount: 1000 },
    ])
  })
})

describe('getExpenseObligations', () => {
  it('derives deterministic pairwise legs for an evenly split 3-way expense', () => {
    const expense = makeExpense({
      id: 'e-even',
      amount: 100,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: { id: 'p0', name: 'P0' }, shares: 100 }],
      paidFor: [
        { participant: { id: 'p0', name: 'P0' }, shares: 1 },
        { participant: { id: 'p1', name: 'P1' }, shares: 1 },
        { participant: { id: 'p2', name: 'P2' }, shares: 1 },
      ],
    })

    const obligations = getExpenseObligations(expense)

    expect(obligations).toEqual([
      { from: 'p2', to: 'p0', amount: 33 },
      { from: 'p1', to: 'p0', amount: 33 },
    ])
    expect(obligations.reduce((sum, leg) => sum + leg.amount, 0)).toBe(66)
  })

  it('splits multi-payer obligations across each creditor', () => {
    const expense = makeExpense({
      id: 'e-multi',
      amount: 200,
      paidBySplitMode: 'EVENLY',
      paidByList: [
        { participant: { id: 'p0', name: 'P0' }, shares: 1 },
        { participant: { id: 'p1', name: 'P1' }, shares: 1 },
      ],
      paidFor: [
        { participant: { id: 'p0', name: 'P0' }, shares: 1 },
        { participant: { id: 'p1', name: 'P1' }, shares: 1 },
        { participant: { id: 'p2', name: 'P2' }, shares: 1 },
      ],
    })

    expect(getExpenseObligations(expense)).toEqual([
      { from: 'p2', to: 'p0', amount: 33 },
      { from: 'p2', to: 'p1', amount: 33 },
    ])
  })

  it('uses itemized item shares and remainder rules', () => {
    const expense = makeExpense({
      id: 'e-items',
      amount: 1000,
      splitMode: 'ITEMIZED',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: { id: 'p0', name: 'P0' }, shares: 1000 }],
      paidFor: [
        { participant: { id: 'p0', name: 'P0' }, shares: 334 },
        { participant: { id: 'p1', name: 'P1' }, shares: 333 },
        { participant: { id: 'p2', name: 'P2' }, shares: 333 },
      ],
      items: [
        {
          amount: 600,
          splitMode: 'EVENLY',
          paidFor: [
            { participant: 'p0', shares: 1 },
            { participant: 'p1', shares: 1 },
          ],
        },
        {
          amount: 400,
          splitMode: 'EVENLY',
          paidFor: [{ participant: 'p2', shares: 1 }],
        },
      ],
    })

    expect(getExpenseObligations(expense)).toEqual([
      { from: 'p2', to: 'p0', amount: 400 },
      { from: 'p1', to: 'p0', amount: 300 },
    ])
  })

  it('rounds residual cents deterministically and omits zero legs', () => {
    const evenly = makeExpense({
      id: 'e-round',
      amount: 10,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: { id: 'p0', name: 'P0' }, shares: 10 }],
      paidFor: [
        { participant: { id: 'p0', name: 'P0' }, shares: 1 },
        { participant: { id: 'p1', name: 'P1' }, shares: 1 },
        { participant: { id: 'p2', name: 'P2' }, shares: 1 },
      ],
    })
    const roundingLegs = getExpenseObligations(evenly)
    expect(roundingLegs).toHaveLength(2)
    expect(roundingLegs).toEqual(
      expect.arrayContaining([
        { from: 'p1', to: 'p0', amount: 3 },
        { from: 'p2', to: 'p0', amount: 3 },
      ]),
    )

    const oneCent = makeExpense({
      id: 'e-one-cent',
      amount: 1,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: { id: 'p0', name: 'P0' }, shares: 1 }],
      paidFor: [
        { participant: { id: 'p0', name: 'P0' }, shares: 1 },
        { participant: { id: 'p1', name: 'P1' }, shares: 1 },
        { participant: { id: 'p2', name: 'P2' }, shares: 1 },
      ],
    })
    expect(getExpenseObligations(oneCent)).toEqual([])
  })
})

describe('getSuggestedSettlements', () => {
  it('clears multiple debtor legs with one payer settlement expense', () => {
    // P0 owes P1 100 and P2 50. Recording those two transfers as one
    // BY_AMOUNT settlement (P0 pays both recipients) should settle the
    // same legs that getSuggestedSettlements recommends.
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 100,
        paidByList: defaultPaidByList('p1', 'P1'),
        paidFor: [{ participant: { id: 'p0', name: 'P0' }, shares: 1 }],
      }),
      makeExpense({
        id: 'e2',
        amount: 50,
        paidByList: defaultPaidByList('p2', 'P2'),
        paidFor: [{ participant: { id: 'p0', name: 'P0' }, shares: 1 }],
      }),
    ]

    const balances = getBalances(expenses)
    expect(getSuggestedSettlements(balances)).toEqual([
      { from: 'p0', to: 'p1', amount: 100 },
      { from: 'p0', to: 'p2', amount: 50 },
    ])

    const combinedSettlement = makeExpense({
      id: 'settlement',
      amount: 150,
      categoryId: 'settlement',
      splitMode: 'BY_AMOUNT',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: { id: 'p0', name: 'P0' }, shares: 150 }],
      paidFor: [
        { participant: { id: 'p1', name: 'P1' }, shares: 100 },
        { participant: { id: 'p2', name: 'P2' }, shares: 50 },
      ],
    })

    const settledBalances = getBalances([...expenses, combinedSettlement])
    expect(getSuggestedSettlements(settledBalances)).toEqual([])
    expect(
      Object.values(settledBalances).every((balance) => balance.total === 0),
    ).toBe(true)
  })

  it('clears multiple payer legs with one recipient settlement expense', () => {
    // P0 and P2 each owe P1 50. One settlement with both debtors as
    // exact-amount payers and P1 as the sole recipient settles both legs.
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 100,
        paidByList: defaultPaidByList('p1', 'P1'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
    ]

    const balances = getBalances(expenses)
    const suggested = getSuggestedSettlements(balances)
    expect(suggested).toHaveLength(2)
    expect(suggested).toEqual(
      expect.arrayContaining([
        { from: 'p0', to: 'p1', amount: 50 },
        { from: 'p2', to: 'p1', amount: 50 },
      ]),
    )

    const combinedSettlement = makeExpense({
      id: 'settlement',
      amount: 100,
      categoryId: 'settlement',
      splitMode: 'BY_AMOUNT',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [
        { participant: { id: 'p0', name: 'P0' }, shares: 50 },
        { participant: { id: 'p2', name: 'P2' }, shares: 50 },
      ],
      paidFor: [{ participant: { id: 'p1', name: 'P1' }, shares: 100 }],
    })

    const settledBalances = getBalances([...expenses, combinedSettlement])
    expect(getSuggestedSettlements(settledBalances)).toEqual([])
    expect(
      Object.values(settledBalances).every((balance) => balance.total === 0),
    ).toBe(true)
  })

  it('sorts balances correctly (positive before negative)', () => {
    const balances = {
      p0: { paid: 100, paidFor: 50, total: 50 }, // positive
      p1: { paid: 0, paidFor: 30, total: -30 }, // negative
      p2: { paid: 50, paidFor: 70, total: -20 }, // negative
    }

    const suggestedSettlements = getSuggestedSettlements(balances)

    // Verify positive balances are settled first
    expect(suggestedSettlements.length).toBeGreaterThan(0)
    expect(suggestedSettlements[0].to).toBe('p0') // p0 has positive balance
  })

  it('handles complex 5+ person scenario', () => {
    // Scenario: 5 people, various expenses
    // Alice paid 300, owes 100 → +200
    // Bob paid 50, owes 100 → -50
    // Carol paid 150, owes 100 → +50
    // Dave paid 0, owes 100 → -100
    // Eve paid 0, owes 100 → -100
    const balances = {
      alice: { paid: 300, paidFor: 100, total: 200 },
      bob: { paid: 50, paidFor: 100, total: -50 },
      carol: { paid: 150, paidFor: 100, total: 50 },
      dave: { paid: 0, paidFor: 100, total: -100 },
      eve: { paid: 0, paidFor: 100, total: -100 },
    }

    const suggestedSettlements = getSuggestedSettlements(balances)

    // Verify sum of suggested settlements balances out
    const totalPaid = suggestedSettlements.reduce((sum, r) => sum + r.amount, 0)
    const totalOwed = 200 + 50 // alice + carol
    expect(totalPaid).toBe(totalOwed)

    // Verify all debtors are covered
    const debtorsSettled = new Set(suggestedSettlements.map((r) => r.from))
    expect(debtorsSettled.has('bob')).toBe(true)
    expect(debtorsSettled.has('dave')).toBe(true)
    expect(debtorsSettled.has('eve')).toBe(true)

    // Verify minimal transactions (should be <= 4 for 5 people)
    expect(suggestedSettlements.length).toBeLessThanOrEqual(4)
  })

  it('handles all participants with negative balances', () => {
    // Simulate a scenario where everyone owes money
    const balances = {
      p0: { paid: 0, paidFor: 100, total: -100 },
      p1: { paid: 0, paidFor: 50, total: -50 },
      p2: { paid: 0, paidFor: 50, total: -50 },
    }

    const suggestedSettlements = getSuggestedSettlements(balances)

    // When all are negative, algorithm still produces "settlements"
    // Verify the function handles this case without throwing
    expect(Array.isArray(suggestedSettlements)).toBe(true)
    expect(suggestedSettlements.length).toBeGreaterThanOrEqual(0)
  })

  it('returns [] when all totals are 0', () => {
    const balances = {
      p0: { paid: 100, paidFor: 100, total: 0 },
      p1: { paid: 50, paidFor: 50, total: 0 },
      p2: { paid: 0, paidFor: 0, total: 0 },
    }

    const suggestedSettlements = getSuggestedSettlements(balances)

    expect(suggestedSettlements).toEqual([])
  })
})

describe('getPublicBalances + getSuggestedSettlements (UI pipeline)', () => {
  it('distributes 1¢ EVENLY/3 so net is zero (no residual to mask)', () => {
    // Global distributeRemainder assigns the single cent to p0 (seed 0).
    // Payer p0 paid 1 and paidFor 1 → total 0; no residual for the UI pipeline.
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 1,
        splitMode: 'EVENLY',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
    ]

    const rawBalances = getBalances(expenses)
    expect(rawBalances.p0).toEqual({ paid: 1, paidFor: 1, total: 0 })
    expect(rawBalances.p1).toEqual({ paid: 0, paidFor: 0, total: 0 })
    expect(rawBalances.p2).toEqual({ paid: 0, paidFor: 0, total: 0 })

    const suggestedSettlements = getSuggestedSettlements(rawBalances)
    expect(suggestedSettlements).toEqual([])

    const publicBalances = getPublicBalances(suggestedSettlements)
    expect(Object.values(publicBalances).every((b) => b.total === 0)).toBe(true)
    expect(Object.keys(publicBalances)).toHaveLength(0)
  })

  it('keeps the public balances consistent with the raw balances when no rounding residual exists', () => {
    // 30 cents split among 3 = 10 each. No rounding leftover; both
    // pipelines should agree.
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 30,
        splitMode: 'EVENLY',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1 },
        ],
      }),
    ]

    const rawBalances = getBalances(expenses)
    expect(rawBalances.p0).toEqual({ paid: 30, paidFor: 10, total: 20 })
    expect(rawBalances.p1).toEqual({ paid: 0, paidFor: 10, total: -10 })
    expect(rawBalances.p2).toEqual({ paid: 0, paidFor: 10, total: -10 })

    const suggestedSettlements = getSuggestedSettlements(rawBalances)
    const publicBalances = getPublicBalances(suggestedSettlements)

    // Both pipelines agree on the same per-participant totals when
    // there is no rounding leftover.
    expect(publicBalances.p0.total).toBe(rawBalances.p0.total)
    expect(publicBalances.p1.total).toBe(rawBalances.p1.total)
    expect(publicBalances.p2.total).toBe(rawBalances.p2.total)
  })

  it('ITEMIZED with items: multi-expense totals ignore per-expense remainder tie-breaks', () => {
    // Two $50 EVENLY/3 itemized expenses. Stored paidFor may already be
    // per-expense rounded (e.g. 1667/1667/1666 each), which would unfairly
    // stack if used as literals. With items present, getBalances recomputes
    // exact rationals → single global distributeRemainder.
    const evenItem = (amount: number) => ({
      amount,
      splitMode: 'EVENLY' as const,
      paidFor: [
        { participant: 'p0', shares: 1 },
        { participant: 'p1', shares: 1 },
        { participant: 'p2', shares: 1 },
      ],
    })

    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 5000,
        splitMode: 'ITEMIZED',
        paidByList: defaultPaidByList('p0', 'P0'),
        // Deliberately unfair stored cents (would bias p0 if used as literals)
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1668 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1666 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1666 },
        ],
        items: [evenItem(5000)],
      }),
      makeExpense({
        id: 'e2',
        amount: 5000,
        splitMode: 'ITEMIZED',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1668 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1666 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1666 },
        ],
        items: [evenItem(5000)],
      }),
    ]

    const balances = getBalances(expenses)

    // Exact: 10000/3 each → 3333/3333/3334 after one global distribution
    expect(
      balances.p0.paidFor + balances.p1.paidFor + balances.p2.paidFor,
    ).toBe(10000)
    expect(
      [balances.p0.paidFor, balances.p1.paidFor, balances.p2.paidFor].sort(
        (a, b) => a - b,
      ),
    ).toEqual([3333, 3333, 3334])
    // Must NOT be the stacked stored bias 3336/3332/3332
    expect(balances.p0.paidFor).not.toBe(3336)
    const net = Object.values(balances).reduce((s, b) => s + b.total, 0)
    expect(net).toBe(0)
  })

  it('ITEMIZED without items falls back to stored paidFor literals', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'e1',
        amount: 5000,
        splitMode: 'ITEMIZED',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1668 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1666 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1666 },
        ],
      }),
      makeExpense({
        id: 'e2',
        amount: 5000,
        splitMode: 'ITEMIZED',
        paidByList: defaultPaidByList('p0', 'P0'),
        paidFor: [
          { participant: { id: 'p0', name: 'P0' }, shares: 1668 },
          { participant: { id: 'p1', name: 'P1' }, shares: 1666 },
          { participant: { id: 'p2', name: 'P2' }, shares: 1666 },
        ],
      }),
    ]

    const balances = getBalances(expenses)
    // Without items: stacked stored cents
    expect(balances.p0.paidFor).toBe(3336)
    expect(balances.p1.paidFor).toBe(3332)
    expect(balances.p2.paidFor).toBe(3332)
  })
})

describe('Ledger balance inputs (folded from ledger.test.ts)', () => {
  it('getBalances produces integer results for ledger minor-unit amounts', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'le-1',
        amount: 333,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: { id: 'lp-a', name: 'A' }, shares: 1 }],
        paidFor: [
          { participant: { id: 'lp-a', name: 'A' }, shares: 1 },
          { participant: { id: 'lp-b', name: 'B' }, shares: 1 },
          { participant: { id: 'lp-c', name: 'C' }, shares: 1 },
        ],
      }),
    ]

    const balances = getBalances(expenses)
    for (const key of Object.keys(balances)) {
      expect(Number.isInteger(balances[key].paid)).toBe(true)
      expect(Number.isInteger(balances[key].paidFor)).toBe(true)
      expect(Number.isInteger(balances[key].total)).toBe(true)
    }
  })

  it('currency conversion metadata does not affect balance math', () => {
    const ledgerCents = 1000
    const expenses: BalancesExpense[] = [
      {
        id: 'le-1',
        amount: ledgerCents,
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: { id: 'lp-a', name: 'A' }, shares: 1 }],
        paidFor: [
          { participant: { id: 'lp-a', name: 'A' }, shares: 400 },
          { participant: { id: 'lp-b', name: 'B' }, shares: 600 },
        ],
      } as BalancesExpense,
    ]

    const balances = getBalances(expenses)
    expect(balances['lp-a'].paid).toBe(1000)
    expect(balances['lp-a'].paidFor).toBe(400)
    expect(balances['lp-b'].paidFor).toBe(600)
    expect(balances['lp-a'].total).toBe(600)
    expect(balances['lp-b'].total).toBe(-600)
  })

  it('settlement does not affect split math from ledger amounts', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'le-1',
        amount: 5000,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        categoryId: 'settlement',
        paidByList: [
          { participant: { id: 'lp-alice', name: 'Alice' }, shares: 1 },
        ],
        paidFor: [
          { participant: { id: 'lp-alice', name: 'Alice' }, shares: 1 },
          { participant: { id: 'lp-bob', name: 'Bob' }, shares: 1 },
        ],
      }),
    ]

    const totals: TotalsExpense[] = [
      {
        id: 'le-1',
        amount: 5000,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        categoryId: 'settlement',
        paidByList: [
          { participant: { id: 'lp-alice', name: 'Alice' }, shares: 1 },
        ],
        paidFor: [
          { participant: { id: 'lp-alice', name: 'Alice' }, shares: 1 },
          { participant: { id: 'lp-bob', name: 'Bob' }, shares: 1 },
        ],
      } as TotalsExpense,
    ]

    const balances = getBalances(expenses)
    expect(balances['lp-alice'].paid).toBe(5000)
    expect(balances['lp-alice'].paidFor).toBe(2500)

    const totalSpending = getTotalGroupSpending(totals)
    expect(totalSpending).toBe(0)
  })

  it('getBalances is unaffected when extra conversion metadata is present', () => {
    const amount = 1000
    const expenses: BalancesExpense[] = [
      {
        id: 'le-1',
        amount,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: { id: 'lp-a', name: 'A' }, shares: 1 }],
        paidFor: [
          { participant: { id: 'lp-a', name: 'A' }, shares: 1 },
          { participant: { id: 'lp-b', name: 'B' }, shares: 1 },
        ],
        originalAmount: 2000,
        originalCurrency: 'EUR',
        conversionRate: 0.5,
      } as unknown as BalancesExpense,
    ]
    const balances = getBalances(expenses)
    expect(balances['lp-a'].paid).toBe(1000)
    expect(balances['lp-a'].paidFor).toBe(500)
  })

  it('handles zero-decimal currency amounts (JPY/minor units only)', () => {
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'le-1',
        amount: 1000,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: { id: 'lp-a', name: 'A' }, shares: 1 }],
        paidFor: [
          { participant: { id: 'lp-a', name: 'A' }, shares: 1 },
          { participant: { id: 'lp-b', name: 'B' }, shares: 1 },
        ],
      }),
    ]
    const balances = getBalances(expenses)
    expect(balances['lp-a'].paid).toBe(1000)
    expect(balances['lp-a'].paidFor).toBe(500)
    expect(balances['lp-b'].paidFor).toBe(500)
  })

  it('getPublicBalances with ledger participant IDs', () => {
    const suggestedSettlements = [
      { from: 'lp-bob', to: 'lp-alice', amount: 2500 },
      { from: 'lp-carol', to: 'lp-alice', amount: 1500 },
    ]
    const balances = getPublicBalances(suggestedSettlements)
    expect(balances['lp-alice'].paid).toBe(4000)
    expect(balances['lp-alice'].paidFor).toBe(0)
    expect(balances['lp-alice'].total).toBe(4000)
    expect(balances['lp-bob'].paidFor).toBe(2500)
    expect(balances['lp-bob'].total).toBe(-2500)
    expect(balances['lp-carol'].paidFor).toBe(1500)
    expect(balances['lp-carol'].total).toBe(-1500)
  })

  it('supports UUID-style ledger participant IDs', () => {
    const aliceId = 'lp-a1b2c3d4-e5f6-7890-abcd-ef1234567890'
    const bobId = 'lp-b2c3d4e5-f6a7-8901-bcde-f12345678901'
    const expenses: BalancesExpense[] = [
      makeExpense({
        id: 'le-1',
        amount: 2000,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        paidByList: [
          { participant: { id: aliceId, name: 'Alice' }, shares: 1 },
        ],
        paidFor: [
          { participant: { id: aliceId, name: 'Alice' }, shares: 1 },
          { participant: { id: bobId, name: 'Bob' }, shares: 1 },
        ],
      }),
    ]
    const balances = getBalances(expenses)
    expect(balances[aliceId].paidFor).toBe(1000)
    expect(balances[bobId].paidFor).toBe(1000)
  })
})
