import {
  getBalances,
  getBalancesByCurrency,
  getDirectSettlements,
  getDirectSettlementsByCurrency,
  getPublicBalances,
  getSuggestedSettlements,
  type BalanceExpense,
  type Balances,
  type SuggestedSettlement,
} from './balances'
import type { SplitMode } from './enums'

const participant = (id: string) => ({ id, name: id.toUpperCase() })

const makeExpense = (
  overrides: Partial<BalanceExpense> = {},
): BalanceExpense => ({
  id: 'e1',
  amount: 0,
  splitMode: 'EVENLY',
  paidBySplitMode: 'EVENLY',
  paidByList: [{ participant: participant('p0'), shares: 1 }],
  paidFor: [{ participant: participant('p0'), shares: 1 }],
  ...overrides,
})

function assertDirectInvariants(legs: SuggestedSettlement[]): void {
  const seen = new Set<string>()
  legs.forEach((leg, index) => {
    expect(leg.from).not.toBe(leg.to)
    expect(Number.isInteger(leg.amount)).toBe(true)
    expect(leg.amount).toBeGreaterThan(0)
    const key = `${leg.from}\u0000${leg.to}`
    expect(seen.has(key)).toBe(false)
    seen.add(key)
    if (index > 0) {
      const previous = legs[index - 1]!
      expect(
        previous.from < leg.from ||
          (previous.from === leg.from && previous.to < leg.to),
      ).toBe(true)
    }
  })
}

function directNetTotals(legs: SuggestedSettlement[]): Record<string, number> {
  const totals: Record<string, number> = {}
  const add = (id: string, delta: number) => {
    const value = (totals[id] ?? 0) + delta
    totals[id] = value === 0 ? 0 : value
  }
  for (const leg of legs) {
    add(leg.from, -leg.amount)
    add(leg.to, leg.amount)
  }
  return totals
}

function expectLegsMatchBalances(
  legs: SuggestedSettlement[],
  balances: Balances,
): void {
  assertDirectInvariants(legs)
  const totals = directNetTotals(legs)
  const ids = new Set([...Object.keys(balances), ...Object.keys(totals)])
  for (const id of ids) {
    expect(totals[id] ?? 0).toBe(balances[id]?.total ?? 0)
  }
}

describe('getDirectSettlements', () => {
  it('splits a simple two-person expense', () => {
    const expenses = [
      makeExpense({
        id: 'e1',
        amount: 1000,
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: participant('p0'), shares: 1000 }],
        paidFor: [
          { participant: participant('p0'), shares: 1 },
          { participant: participant('p1'), shares: 1 },
        ],
      }),
    ]

    const direct = getDirectSettlements(expenses)
    expect(direct).toEqual([{ from: 'p1', to: 'p0', amount: 500 }])
    expectLegsMatchBalances(direct, getBalances(expenses))
  })

  it('distributes a multi-payer expense in proportion to exact contributions', () => {
    const expenses = [
      makeExpense({
        id: 'e1',
        amount: 300,
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [
          { participant: participant('p0'), shares: 100 },
          { participant: participant('p1'), shares: 200 },
        ],
        paidFor: [{ participant: participant('p2'), shares: 1 }],
      }),
    ]

    const direct = getDirectSettlements(expenses)
    expect(direct).toEqual([
      { from: 'p2', to: 'p0', amount: 100 },
      { from: 'p2', to: 'p1', amount: 200 },
    ])
    expectLegsMatchBalances(direct, getBalances(expenses))
  })

  it('nets opposing debts within a pair and drops exact cancellations', () => {
    const p1OwesP0 = makeExpense({
      id: 'e1',
      amount: 100,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: participant('p0'), shares: 100 }],
      paidFor: [{ participant: participant('p1'), shares: 1 }],
    })
    const p0OwesP1 = makeExpense({
      id: 'e2',
      amount: 70,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: participant('p1'), shares: 70 }],
      paidFor: [{ participant: participant('p0'), shares: 1 }],
    })

    const partial = [p1OwesP0, p0OwesP1]
    const partialDirect = getDirectSettlements(partial)
    expect(partialDirect).toEqual([{ from: 'p1', to: 'p0', amount: 30 }])
    expectLegsMatchBalances(partialDirect, getBalances(partial))

    const exactCancellation = [p1OwesP0, { ...p0OwesP1, amount: 100 }]
    expect(getDirectSettlements(exactCancellation)).toEqual([])
  })

  it('keeps direct chain legs while simplified settlements shortcut the chain', () => {
    const expenses = [
      makeExpense({
        id: 'e1',
        amount: 100,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: participant('p0'), shares: 100 }],
        paidFor: [{ participant: participant('p1'), shares: 1 }],
      }),
      makeExpense({
        id: 'e2',
        amount: 100,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: participant('p1'), shares: 100 }],
        paidFor: [{ participant: participant('p2'), shares: 1 }],
      }),
    ]

    const balances = getBalances(expenses)
    expect(getSuggestedSettlements(balances)).toEqual([
      { from: 'p2', to: 'p0', amount: 100 },
    ])

    const direct = getDirectSettlements(expenses)
    expect(direct).toEqual([
      { from: 'p1', to: 'p0', amount: 100 },
      { from: 'p2', to: 'p1', amount: 100 },
    ])
    expectLegsMatchBalances(direct, balances)
  })

  it('reduces a pair with a recorded settlement and flips direction on excess', () => {
    const original = makeExpense({
      id: 'e1',
      amount: 100,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: participant('p0'), shares: 100 }],
      paidFor: [{ participant: participant('p1'), shares: 1 }],
    })
    const settlement = (id: string, amount: number): BalanceExpense =>
      makeExpense({
        id,
        categoryId: 'settlement',
        amount,
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: participant('p1'), shares: amount }],
        paidFor: [{ participant: participant('p0'), shares: amount }],
      })

    const partial = [original, settlement('s1', 40)]
    const partialDirect = getDirectSettlements(partial)
    expect(partialDirect).toEqual([{ from: 'p1', to: 'p0', amount: 60 }])
    expectLegsMatchBalances(partialDirect, getBalances(partial))

    const excess = [original, settlement('s2', 150)]
    const excessDirect = getDirectSettlements(excess)
    expect(excessDirect).toEqual([{ from: 'p0', to: 'p1', amount: 50 }])
    expectLegsMatchBalances(excessDirect, getBalances(excess))
  })

  it('supports a settlement expense with multiple payers and clears when complete', () => {
    const expense = makeExpense({
      id: 'e1',
      amount: 100,
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: participant('p2'), shares: 100 }],
      paidFor: [
        { participant: participant('p0'), shares: 1 },
        { participant: participant('p1'), shares: 1 },
      ],
    })
    const multiPayerSettlement = makeExpense({
      id: 's1',
      categoryId: 'settlement',
      amount: 60,
      splitMode: 'BY_AMOUNT',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [
        { participant: participant('p0'), shares: 20 },
        { participant: participant('p1'), shares: 40 },
      ],
      paidFor: [{ participant: participant('p2'), shares: 60 }],
    })

    const partial = [expense, multiPayerSettlement]
    const partialDirect = getDirectSettlements(partial)
    expect(partialDirect).toEqual([
      { from: 'p0', to: 'p2', amount: 30 },
      { from: 'p1', to: 'p2', amount: 10 },
    ])
    expectLegsMatchBalances(partialDirect, getBalances(partial))

    const clearingSettlement = makeExpense({
      ...multiPayerSettlement,
      id: 's2',
      amount: 100,
      paidByList: [
        { participant: participant('p0'), shares: 50 },
        { participant: participant('p1'), shares: 50 },
      ],
      paidFor: [{ participant: participant('p2'), shares: 100 }],
    })
    const cleared = [expense, clearingSettlement]
    expect(getDirectSettlements(cleared)).toEqual([])
    expect(
      Object.values(getBalances(cleared)).every(
        (balance) => balance.total === 0,
      ),
    ).toBe(true)
  })

  it('handles BY_SHARES expenses', () => {
    const expenses = [
      makeExpense({
        id: 'e1',
        amount: 600,
        splitMode: 'BY_SHARES',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: participant('p0'), shares: 1 }],
        paidFor: [
          { participant: participant('p0'), shares: 1 },
          { participant: participant('p1'), shares: 2 },
          { participant: participant('p2'), shares: 3 },
        ],
      }),
    ]

    const direct = getDirectSettlements(expenses)
    expect(direct).toEqual([
      { from: 'p1', to: 'p0', amount: 200 },
      { from: 'p2', to: 'p0', amount: 300 },
    ])
    expectLegsMatchBalances(direct, getBalances(expenses))
  })

  it('handles BY_PERCENTAGE expenses in basis points', () => {
    const expenses = [
      makeExpense({
        id: 'e1',
        amount: 250,
        splitMode: 'BY_PERCENTAGE',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: participant('p0'), shares: 1 }],
        paidFor: [
          { participant: participant('p0'), shares: 2000 },
          { participant: participant('p1'), shares: 3000 },
          { participant: participant('p2'), shares: 5000 },
        ],
      }),
    ]

    const direct = getDirectSettlements(expenses)
    expect(direct).toEqual([
      { from: 'p1', to: 'p0', amount: 75 },
      { from: 'p2', to: 'p0', amount: 125 },
    ])
    expectLegsMatchBalances(direct, getBalances(expenses))
  })

  it('handles BY_AMOUNT literal shares and the primary-payer residual', () => {
    const expenses = [
      makeExpense({
        id: 'e1',
        amount: 101,
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: participant('p0'), shares: 1 }],
        paidFor: [
          { participant: participant('p0'), shares: 10 },
          { participant: participant('p1'), shares: 10 },
          { participant: participant('p2'), shares: 10 },
        ],
      }),
    ]

    const direct = getDirectSettlements(expenses)
    expect(direct).toEqual([
      { from: 'p1', to: 'p0', amount: 10 },
      { from: 'p2', to: 'p0', amount: 10 },
    ])
    expectLegsMatchBalances(direct, getBalances(expenses))
  })

  it('handles ITEMIZED expenses with an itemized remainder', () => {
    const expenses = [
      makeExpense({
        id: 'e1',
        amount: 1000,
        splitMode: 'ITEMIZED',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: participant('p0'), shares: 1000 }],
        paidFor: [
          { participant: participant('p0'), shares: 300 },
          { participant: participant('p1'), shares: 400 },
          { participant: participant('p2'), shares: 300 },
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
            amount: 200,
            splitMode: 'EVENLY',
            paidFor: [{ participant: 'p2', shares: 1 }],
          },
        ],
        itemizedRemainder: {
          splitMode: 'BY_SHARES',
          paidFor: [
            { participant: 'p1', shares: 1 },
            { participant: 'p2', shares: 1 },
          ],
        },
      }),
    ]

    const direct = getDirectSettlements(expenses)
    expect(direct).toEqual([
      { from: 'p1', to: 'p0', amount: 400 },
      { from: 'p2', to: 'p0', amount: 300 },
    ])
    expectLegsMatchBalances(direct, getBalances(expenses))
  })

  it('handles cross-currency ledger and native-currency direct legs', () => {
    const crossExpense = makeExpense({
      id: 'usd',
      amount: 9200,
      originalAmount: 10000,
      originalCurrency: 'USD',
      conversionRate: 0.92,
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [
        { participant: participant('p1'), shares: 7000 },
        { participant: participant('p2'), shares: 3000 },
      ],
      paidFor: [
        { participant: participant('p1'), shares: 1 },
        { participant: participant('p2'), shares: 1 },
      ],
    })

    const ledgerDirect = getDirectSettlements([crossExpense])
    expect(ledgerDirect).toEqual([{ from: 'p2', to: 'p1', amount: 1840 }])
    expectLegsMatchBalances(ledgerDirect, getBalances([crossExpense]))

    const byCurrency = getDirectSettlementsByCurrency([crossExpense], 'EUR')
    expect(byCurrency).toEqual({
      USD: [{ from: 'p2', to: 'p1', amount: 2000 }],
    })
    expectLegsMatchBalances(
      byCurrency.USD ?? [],
      getBalancesByCurrency([crossExpense], 'EUR').USD ?? {},
    )
  })

  it('uses native item amounts for converted ITEMIZED expenses', () => {
    const crossItemized = makeExpense({
      id: 'usd-items',
      amount: 1800,
      originalAmount: 2000,
      originalCurrency: 'USD',
      conversionRate: 0.9,
      splitMode: 'ITEMIZED',
      paidBySplitMode: 'EVENLY',
      paidByList: [{ participant: participant('p0'), shares: 1 }],
      paidFor: [
        { participant: participant('p0'), shares: 1000 },
        { participant: participant('p1'), shares: 1000 },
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
    })

    expect(getDirectSettlements([crossItemized])).toEqual([
      { from: 'p1', to: 'p0', amount: 900 },
    ])
    expect(getDirectSettlementsByCurrency([crossItemized], 'EUR')).toEqual({
      USD: [{ from: 'p1', to: 'p0', amount: 1000 }],
    })
  })

  it('groups multi-currency buckets exactly like getBalancesByCurrency', () => {
    const crossExpense = makeExpense({
      id: 'usd',
      amount: 9200,
      originalAmount: 10000,
      originalCurrency: 'USD',
      conversionRate: 0.92,
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [
        { participant: participant('p1'), shares: 7000 },
        { participant: participant('p2'), shares: 3000 },
      ],
      paidFor: [
        { participant: participant('p1'), shares: 1 },
        { participant: participant('p2'), shares: 1 },
      ],
    })
    const normalExpense = makeExpense({
      id: 'eur',
      amount: 5000,
      splitMode: 'EVENLY',
      paidBySplitMode: 'EVENLY',
      paidByList: [{ participant: participant('p0'), shares: 1 }],
      paidFor: [{ participant: participant('p1'), shares: 1 }],
    })

    const expenses = [crossExpense, normalExpense]
    const balancesByCurrency = getBalancesByCurrency(expenses, 'EUR')
    const directByCurrency = getDirectSettlementsByCurrency(expenses, 'EUR')

    expect(Object.keys(directByCurrency)).toEqual(
      Object.keys(balancesByCurrency),
    )
    expect(directByCurrency).toEqual({
      USD: [{ from: 'p2', to: 'p1', amount: 2000 }],
      EUR: [{ from: 'p1', to: 'p0', amount: 5000 }],
    })
    for (const [currencyCode, balances] of Object.entries(balancesByCurrency)) {
      expectLegsMatchBalances(directByCurrency[currencyCode] ?? [], balances)
    }

    expect(
      Object.keys(getDirectSettlementsByCurrency([normalExpense], null)),
    ).toEqual(Object.keys(getBalancesByCurrency([normalExpense], null)))
    expect(getDirectSettlementsByCurrency([], 'EUR')).toEqual({})
  })

  it('handles zero-share participants and zero-amount expenses without self legs', () => {
    const zeroShare = [
      makeExpense({
        id: 'e1',
        amount: 100,
        splitMode: 'BY_SHARES',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: participant('p0'), shares: 1 }],
        paidFor: [
          { participant: participant('p0'), shares: 0 },
          { participant: participant('p1'), shares: 3 },
        ],
      }),
    ]
    const zeroShareDirect = getDirectSettlements(zeroShare)
    expect(zeroShareDirect).toEqual([{ from: 'p1', to: 'p0', amount: 100 }])
    expectLegsMatchBalances(zeroShareDirect, getBalances(zeroShare))

    const zeroAmount = [
      makeExpense({
        id: 'e2',
        amount: 0,
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [
          { participant: participant('p0'), shares: 0 },
          { participant: participant('p1'), shares: 0 },
        ],
        paidFor: [
          { participant: participant('p0'), shares: 1 },
          { participant: participant('p1'), shares: 1 },
        ],
      }),
    ]
    expect(getDirectSettlements(zeroAmount)).toEqual([])
  })

  it('handles negative shares by flipping the obligation direction', () => {
    const expenses = [
      makeExpense({
        id: 'e1',
        amount: 100,
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: participant('p0'), shares: 1 }],
        paidFor: [
          { participant: participant('p0'), shares: 120 },
          { participant: participant('p1'), shares: -20 },
        ],
      }),
    ]

    const direct = getDirectSettlements(expenses)
    expect(direct).toEqual([{ from: 'p0', to: 'p1', amount: 20 }])
    expectLegsMatchBalances(direct, getBalances(expenses))
  })

  it('falls back deterministically for negative expenses with degenerate payer totals', () => {
    const negativeSinglePayer = [
      makeExpense({
        id: 'e1',
        amount: -100,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: participant('p0'), shares: 1 }],
        paidFor: [
          { participant: participant('p0'), shares: 1 },
          { participant: participant('p1'), shares: 1 },
        ],
      }),
    ]
    const singlePayerDirect = getDirectSettlements(negativeSinglePayer)
    expect(singlePayerDirect).toEqual([{ from: 'p0', to: 'p1', amount: 50 }])
    expectLegsMatchBalances(singlePayerDirect, getBalances(negativeSinglePayer))

    // Exact inferred payer contributions are negative (-100 / -200), so the
    // fallback uses the stored positive shares (1 : 2) instead.
    const storedShareFallback = [
      makeExpense({
        id: 'e2',
        amount: -300,
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_SHARES',
        paidByList: [
          { participant: participant('p0'), shares: 1 },
          { participant: participant('p1'), shares: 2 },
        ],
        paidFor: [{ participant: participant('p2'), shares: 1 }],
      }),
    ]
    const storedDirect = getDirectSettlements(storedShareFallback)
    expect(storedDirect).toEqual([
      { from: 'p0', to: 'p2', amount: 100 },
      { from: 'p1', to: 'p2', amount: 200 },
    ])
    expectLegsMatchBalances(storedDirect, getBalances(storedShareFallback))

    // Stored shares are negative too; their magnitudes still form a 1:2
    // basis, so the stored-share fallback preserves the proportionality.
    const negativeStoredShares = [
      makeExpense({
        id: 'e3',
        amount: -300,
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [
          { participant: participant('p0'), shares: -100 },
          { participant: participant('p1'), shares: -200 },
        ],
        paidFor: [{ participant: participant('p2'), shares: 1 }],
      }),
    ]
    const negativeStoredDirect = getDirectSettlements(negativeStoredShares)
    expect(negativeStoredDirect).toEqual([
      { from: 'p0', to: 'p2', amount: 100 },
      { from: 'p1', to: 'p2', amount: 200 },
    ])
    expectLegsMatchBalances(
      negativeStoredDirect,
      getBalances(negativeStoredShares),
    )

    // Mixed-sign stored shares cancel to zero, so the final fallback splits
    // equally among payers.
    const equalFallback = [
      makeExpense({
        id: 'e3b',
        amount: -100,
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [
          { participant: participant('p0'), shares: 50 },
          { participant: participant('p1'), shares: -50 },
        ],
        paidFor: [{ participant: participant('p2'), shares: 1 }],
      }),
    ]
    const equalDirect = getDirectSettlements(equalFallback)
    expect(equalDirect).toEqual([
      { from: 'p0', to: 'p2', amount: 50 },
      { from: 'p1', to: 'p2', amount: 50 },
    ])
    expectLegsMatchBalances(equalDirect, getBalances(equalFallback))

    // Zero payer total with a positive stored-share total also takes the
    // equal-split fallback and never divides by zero.
    const zeroPayerTotal = [
      makeExpense({
        id: 'e4',
        amount: -100,
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_PERCENTAGE',
        paidByList: [
          { participant: participant('p0'), shares: 0 },
          { participant: participant('p1'), shares: 0 },
        ],
        paidFor: [{ participant: participant('p2'), shares: 1 }],
      }),
    ]
    const zeroPayerDirect = getDirectSettlements(zeroPayerTotal)
    expect(zeroPayerDirect).toEqual([
      { from: 'p0', to: 'p2', amount: 50 },
      { from: 'p1', to: 'p2', amount: 50 },
    ])
    expectLegsMatchBalances(zeroPayerDirect, getBalances(zeroPayerTotal))
  })

  it('allocates settlement-category and synthetic shared-expense rows uniformly', () => {
    const ordinary = makeExpense({
      id: 'e1',
      amount: 100,
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: participant('p1'), shares: 100 }],
      paidFor: [{ participant: participant('p0'), shares: 1 }],
    })
    const withSettlementCategory = {
      ...ordinary,
      categoryId: 'settlement',
    } as BalanceExpense
    const syntheticSharedExpense = {
      ...ordinary,
      id: 'shared-1',
      friendId: 'friend-1',
      sharedExpenseId: 'shared-expense-1',
      synthetic: true,
      amount: 200,
      paidByList: [{ participant: participant('p1'), shares: 200 }],
    } as BalanceExpense

    const expected = [{ from: 'p0', to: 'p1', amount: 100 }]
    expect(getDirectSettlements([ordinary])).toEqual(expected)
    expect(getDirectSettlements([withSettlementCategory])).toEqual(expected)
    expect(getDirectSettlements([syntheticSharedExpense])).toEqual([
      { from: 'p0', to: 'p1', amount: 200 },
    ])
  })

  it('returns deterministic sorted legs with positive integer amounts only', () => {
    const expenses = [
      makeExpense({
        id: 'e1',
        amount: 100,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: participant('p2'), shares: 100 }],
        paidFor: [{ participant: participant('p0'), shares: 1 }],
      }),
      makeExpense({
        id: 'e2',
        amount: 50,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: participant('p2'), shares: 50 }],
        paidFor: [{ participant: participant('p1'), shares: 1 }],
      }),
      makeExpense({
        id: 'e3',
        amount: 30,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: participant('p0'), shares: 30 }],
        paidFor: [{ participant: participant('p1'), shares: 1 }],
      }),
    ]

    const direct = getDirectSettlements(expenses)
    expect(direct).toEqual([
      { from: 'p0', to: 'p2', amount: 100 },
      { from: 'p1', to: 'p0', amount: 30 },
      { from: 'p1', to: 'p2', amount: 50 },
    ])
    assertDirectInvariants(direct)
    expectLegsMatchBalances(direct, getBalances(expenses))
  })

  it('does not depend on participant map insertion or array order', () => {
    const expense = makeExpense({
      id: 'e1',
      amount: 301,
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [
        { participant: participant('p0'), shares: 100 },
        { participant: participant('p1'), shares: 201 },
      ],
      paidFor: [
        { participant: participant('p0'), shares: 1 },
        { participant: participant('p1'), shares: 1 },
        { participant: participant('p2'), shares: 1 },
      ],
    })
    const reordered = {
      ...Object.fromEntries(Object.entries(expense).reverse()),
      paidByList: [...expense.paidByList].reverse(),
      paidFor: [...expense.paidFor].reverse(),
    } as BalanceExpense

    const direct = getDirectSettlements([expense])
    expect(getDirectSettlements([reordered])).toEqual(direct)
    expectLegsMatchBalances(direct, getBalances([expense]))
  })

  it('keeps disconnected components zero-sum without cross-component legs', () => {
    const expenses = [
      makeExpense({
        id: 'e1',
        amount: 1,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: participant('a'), shares: 1 }],
        paidFor: [
          { participant: participant('a'), shares: 1 },
          { participant: participant('b'), shares: 1 },
        ],
      }),
      makeExpense({
        id: 'e2',
        amount: 1,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ participant: participant('c'), shares: 1 }],
        paidFor: [
          { participant: participant('c'), shares: 1 },
          { participant: participant('d'), shares: 1 },
        ],
      }),
    ]

    const balances = getBalances(expenses)
    // Global rounding spills the paidFor cents into {a,b}: component sums are
    // -1 and +1 instead of zero.
    expect(balances.a.total + balances.b.total).toBe(-1)
    expect(balances.c.total + balances.d.total).toBe(1)

    const direct = getDirectSettlements(expenses)
    expect(direct).toEqual([{ from: 'b', to: 'a', amount: 1 }])
    assertDirectInvariants(direct)

    const firstComponent = new Set(['a', 'b'])
    for (const leg of direct) {
      expect(firstComponent.has(leg.from)).toBe(firstComponent.has(leg.to))
    }

    const totals = directNetTotals(direct)
    const componentSum = (ids: string[]) =>
      ids.reduce((sum, id) => sum + (totals[id] ?? 0), 0)
    expect(componentSum(['a', 'b'])).toBe(0)
    expect(componentSum(['c', 'd'])).toBe(0)

    // The canonical (smallest id) participant absorbs the discrepancy; every
    // other participant matches the simplified projection exactly.
    expect(totals.a ?? 0).toBe(balances.a.total - -1)
    expect(totals.b ?? 0).toBe(balances.b.total)
    expect(totals.c ?? 0).toBe(balances.c.total - 1)
    expect(totals.d ?? 0).toBe(balances.d.total)
  })

  it('getPublicBalances reflects direct legs and conserves participant totals', () => {
    const expenses = [
      makeExpense({
        id: 'e1',
        amount: 100,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: participant('p0'), shares: 100 }],
        paidFor: [{ participant: participant('p1'), shares: 1 }],
      }),
      makeExpense({
        id: 'e2',
        amount: 100,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: participant('p1'), shares: 100 }],
        paidFor: [{ participant: participant('p2'), shares: 1 }],
      }),
    ]

    const balances = getBalances(expenses)
    const direct = getDirectSettlements(expenses)
    const publicBalances = getPublicBalances(direct)
    const simplifiedPublic = getPublicBalances(
      getSuggestedSettlements(balances),
    )

    expect(publicBalances.p1).toEqual({ paid: 100, paidFor: 100, total: 0 })
    expect(publicBalances.p0).toEqual({ paid: 100, paidFor: 0, total: 100 })
    expect(publicBalances.p2).toEqual({ paid: 0, paidFor: 100, total: -100 })

    for (const id of ['p0', 'p1', 'p2']) {
      expect(publicBalances[id]?.total ?? 0).toBe(balances[id]?.total ?? 0)
      expect(simplifiedPublic[id]?.total ?? 0).toBe(balances[id]?.total ?? 0)
    }
    expect(
      Object.values(publicBalances).reduce(
        (sum, balance) => sum + balance.total,
        0,
      ),
    ).toBe(0)
  })
})

function createRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state += 0x6d2b79f5
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function randomInt(random: () => number, min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1))
}

function randomChoice<T>(random: () => number, values: readonly T[]): T {
  return values[randomInt(random, 0, values.length - 1)]!
}

function shuffle<T>(random: () => number, values: readonly T[]): T[] {
  const result = [...values]
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInt(random, 0, index)
    const temp = result[index]!
    result[index] = result[swapIndex]!
    result[swapIndex] = temp
  }
  return result
}

function positiveComposition(
  random: () => number,
  total: number,
  count: number,
): number[] {
  const parts = Array.from({ length: count }, () => 1)
  let remaining = total - count
  while (remaining > 0) {
    const index = randomInt(random, 0, count - 1)
    const chunk = randomInt(random, 1, remaining)
    parts[index] = parts[index]! + chunk
    remaining -= chunk
  }
  return parts
}

type NonItemizedSplitMode = Exclude<SplitMode, 'ITEMIZED'>

function randomShareMode(random: () => number): NonItemizedSplitMode {
  return randomChoice(random, [
    'EVENLY',
    'BY_SHARES',
    'BY_PERCENTAGE',
    'BY_AMOUNT',
  ])
}

function buildShareRows(
  random: () => number,
  ids: string[],
  splitMode: NonItemizedSplitMode,
  amount: number,
): Array<{ participant: { id: string; name: string }; shares: number }> {
  const shares =
    splitMode === 'EVENLY'
      ? ids.map(() => 1)
      : splitMode === 'BY_SHARES'
        ? ids.map(() => randomInt(random, 1, 100))
        : splitMode === 'BY_PERCENTAGE'
          ? positiveComposition(random, 10000, ids.length)
          : positiveComposition(random, amount, ids.length)
  return ids.map((id, index) => ({
    participant: participant(id),
    shares: shares[index]!,
  }))
}

describe('getDirectSettlements property checks', () => {
  it('matches getBalances participant totals for randomized connected scenarios', () => {
    const random = createRandom(20260417)
    for (let scenario = 0; scenario < 40; scenario += 1) {
      const participantCount = randomInt(random, 2, 5)
      const ids = Array.from(
        { length: participantCount },
        (_, index) => `p${index}`,
      )
      const expenseCount = randomInt(random, 1, 5)
      const expenses: BalanceExpense[] = []

      for (
        let expenseIndex = 0;
        expenseIndex < expenseCount;
        expenseIndex += 1
      ) {
        const amount = randomInt(
          random,
          Math.max(4, participantCount * 2 + 2),
          5000,
        )
        const payerIds = shuffle(random, ids).slice(
          0,
          randomInt(random, 1, Math.min(3, participantCount)),
        )
        const paidBySplitMode = randomShareMode(random)
        const paidByList = buildShareRows(
          random,
          payerIds,
          paidBySplitMode,
          amount,
        )
        const isItemized = random() < 0.2
        if (isItemized) {
          const itemAmount = randomInt(
            random,
            participantCount,
            amount - participantCount,
          )
          const itemMode = randomShareMode(random)
          const itemRows = buildShareRows(random, ids, itemMode, itemAmount)
          const remainderMode = randomShareMode(random)
          const remainderRows = buildShareRows(
            random,
            ids,
            remainderMode,
            amount - itemAmount,
          )
          expenses.push(
            makeExpense({
              id: `s${scenario}-e${expenseIndex}`,
              amount,
              splitMode: 'ITEMIZED',
              paidBySplitMode,
              paidByList,
              paidFor: buildShareRows(random, ids, 'EVENLY', amount),
              items: [
                {
                  amount: itemAmount,
                  splitMode: itemMode,
                  paidFor: itemRows.map((row) => ({
                    participant: row.participant.id,
                    shares: row.shares,
                  })),
                },
              ],
              itemizedRemainder: {
                splitMode: remainderMode,
                paidFor: remainderRows.map((row) => ({
                  participant: row.participant.id,
                  shares: row.shares,
                })),
              },
            }),
          )
          continue
        }

        const splitMode = randomShareMode(random)
        expenses.push(
          makeExpense({
            id: `s${scenario}-e${expenseIndex}`,
            amount,
            splitMode,
            paidBySplitMode,
            paidByList,
            paidFor: buildShareRows(random, ids, splitMode, amount),
          }),
        )
      }

      const balances = getBalances(expenses)
      const direct = getDirectSettlements(expenses)
      expectLegsMatchBalances(direct, balances)
      expect(
        Object.values(directNetTotals(direct)).reduce(
          (sum, total) => sum + total,
          0,
        ),
      ).toBe(0)
    }
  })

  it('matches getBalancesByCurrency per bucket for randomized multi-currency scenarios', () => {
    const random = createRandom(987654321)
    for (let scenario = 0; scenario < 25; scenario += 1) {
      const participantCount = randomInt(random, 2, 4)
      const ids = Array.from(
        { length: participantCount },
        (_, index) => `p${index}`,
      )
      const expenseCount = randomInt(random, 1, 3)
      const expenses: BalanceExpense[] = []

      for (
        let expenseIndex = 0;
        expenseIndex < expenseCount;
        expenseIndex += 1
      ) {
        const payerIds = shuffle(random, ids).slice(
          0,
          randomInt(random, 1, Math.min(2, participantCount)),
        )
        const isCrossCurrency = random() < 0.5
        if (isCrossCurrency) {
          const originalAmount = randomInt(
            random,
            Math.max(4, participantCount),
            3000,
          )
          const conversionRate = randomChoice(random, [0.5, 0.92, 1.25, 1.5, 2])
          const amount = Math.round(originalAmount * conversionRate)
          const splitMode = randomShareMode(random)
          const originalCurrency = randomChoice(random, ['USD', 'GBP', 'JPY'])
          expenses.push(
            makeExpense({
              id: `m${scenario}-e${expenseIndex}`,
              amount,
              originalAmount,
              originalCurrency,
              conversionRate,
              splitMode,
              paidBySplitMode: 'BY_AMOUNT',
              paidByList: buildShareRows(
                random,
                payerIds,
                'BY_AMOUNT',
                originalAmount,
              ),
              paidFor: buildShareRows(random, ids, splitMode, originalAmount),
            }),
          )
          continue
        }

        const amount = randomInt(random, Math.max(4, participantCount), 3000)
        const splitMode = randomShareMode(random)
        const paidBySplitMode = randomShareMode(random)
        expenses.push(
          makeExpense({
            id: `m${scenario}-e${expenseIndex}`,
            amount,
            splitMode,
            paidBySplitMode,
            paidByList: buildShareRows(
              random,
              payerIds,
              paidBySplitMode,
              amount,
            ),
            paidFor: buildShareRows(random, ids, splitMode, amount),
          }),
        )
      }

      const balancesByCurrency = getBalancesByCurrency(expenses, 'EUR')
      const directByCurrency = getDirectSettlementsByCurrency(expenses, 'EUR')
      expect(Object.keys(directByCurrency)).toEqual(
        Object.keys(balancesByCurrency),
      )
      for (const [currencyCode, balances] of Object.entries(
        balancesByCurrency,
      )) {
        expectLegsMatchBalances(directByCurrency[currencyCode] ?? [], balances)
      }

      expectLegsMatchBalances(
        getDirectSettlements(expenses),
        getBalances(expenses),
      )
    }
  })
})
