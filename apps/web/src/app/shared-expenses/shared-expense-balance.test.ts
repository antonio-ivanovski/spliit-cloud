import { describe, expect, it } from 'vitest'

import {
  getCurrencyFromGroup,
  getExpenseObligations,
  computePaidForFromItems,
} from '@spliit/domain'

import { buildSharedExpenseBalanceExpense } from './shared-expense-balance'

const usd = getCurrencyFromGroup({ currency: '$', currencyCode: 'USD' })

describe('buildSharedExpenseBalanceExpense', () => {
  it('derives pairwise debts across a two-person shared expense', () => {
    const balanceExpense = buildSharedExpenseBalanceExpense({
      values: {
        amount: 60,
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: 'alex', shares: 60 }],
        paidFor: [
          { participant: 'alex', shares: 1 },
          { participant: 'sam', shares: 1 },
        ],
      },
      currency: usd,
      participantIds: ['alex', 'sam'],
      expenseId: 'shared-1',
    })

    expect(getExpenseObligations(balanceExpense)).toEqual([
      { from: 'sam', to: 'alex', amount: 3000 },
    ])
  })

  it('splits one payment across several friends', () => {
    const balanceExpense = buildSharedExpenseBalanceExpense({
      values: {
        amount: 30,
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: 'alex', shares: 30 }],
        paidFor: [
          { participant: 'alex', shares: 1 },
          { participant: 'sam', shares: 1 },
          { participant: 'jo', shares: 1 },
        ],
      },
      currency: usd,
      participantIds: ['alex', 'sam', 'jo'],
      expenseId: 'shared-2',
    })

    expect(getExpenseObligations(balanceExpense)).toEqual(
      expect.arrayContaining([
        { from: 'sam', to: 'alex', amount: 1000 },
        { from: 'jo', to: 'alex', amount: 1000 },
      ]),
    )
  })

  it('uses itemized and proportional remainder splits from the live form', () => {
    const balanceExpense = buildSharedExpenseBalanceExpense({
      values: {
        amount: 40,
        splitMode: 'ITEMIZED',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: 'alex', shares: 40 }],
        paidFor: [
          { participant: 'alex', shares: 10 },
          { participant: 'sam', shares: 30 },
        ],
        items: [
          {
            id: 'item-1',
            title: 'Snacks',
            unitPrice: 10,
            quantity: 1,
            splitMode: 'EVENLY',
            paidFor: [
              { participant: 'alex', shares: 1 },
              { participant: 'sam', shares: 1 },
            ],
          },
        ],
        itemizedRemainder: {
          allocationMode: 'CUSTOM',
          splitMode: 'BY_AMOUNT',
          paidFor: [
            { participant: 'alex', shares: 0 },
            { participant: 'sam', shares: 30 },
          ],
        },
      },
      currency: usd,
      participantIds: ['alex', 'sam'],
      expenseId: 'shared-1',
    })

    // Alex paid 40; Alex's share is 5 (half of the 10 item) and Sam's is 35.
    expect(getExpenseObligations(balanceExpense)).toEqual([
      { from: 'sam', to: 'alex', amount: 3500 },
    ])
  })

  it('uses the canonical expense id for three-way uneven remainder allocation', () => {
    const values = {
      amount: 10,
      splitMode: 'ITEMIZED' as const,
      paidBySplitMode: 'BY_AMOUNT' as const,
      paidByList: [{ participant: 'alex', shares: 10 }],
      paidFor: [],
      items: [
        {
          id: 'item-1',
          title: 'Snack',
          unitPrice: 10,
          quantity: 1,
          splitMode: 'EVENLY' as const,
          paidFor: [
            { participant: 'alex', shares: 1 },
            { participant: 'sam', shares: 1 },
            { participant: 'jo', shares: 1 },
          ],
        },
      ],
      itemizedRemainder: {
        allocationMode: 'CUSTOM' as const,
        splitMode: 'EVENLY' as const,
        paidFor: [],
      },
    }
    const participantIds = ['alex', 'sam', 'jo']
    const expenseId = 'shared-2'
    const balanceExpense = buildSharedExpenseBalanceExpense({
      values,
      currency: usd,
      participantIds,
      expenseId,
    })

    const direct = computePaidForFromItems(
      [
        {
          id: 'item-1',
          title: 'Snack',
          unitPrice: 1000,
          quantity: 1000,
          amount: 1000,
          splitMode: 'EVENLY',
          paidFor: participantIds.map((participant) => ({
            participant,
            shares: 1,
          })),
        },
      ],
      participantIds,
      1000,
      {
        allocationMode: 'CUSTOM',
        splitMode: 'EVENLY',
        paidFor: [],
      },
      expenseId,
    ).paidFor
    const previewRows = balanceExpense.paidFor.map((row) => ({
      participant: row.participant.id,
      shares: row.shares,
    }))

    expect(balanceExpense.id).toBe(expenseId)
    expect(previewRows).toEqual(direct)
    // A seeded remainder puts the odd cent on Jo; seed 0 would put it on Alex.
    expect(previewRows).toEqual([
      { participant: 'alex', shares: 333 },
      { participant: 'sam', shares: 333 },
      { participant: 'jo', shares: 334 },
    ])
  })

  it('reverses obligations for negative refund/income totals', () => {
    const balanceExpense = buildSharedExpenseBalanceExpense({
      values: {
        amount: -60,
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: 'alex', shares: -60 }],
        paidFor: [
          { participant: 'alex', shares: 1 },
          { participant: 'sam', shares: 1 },
        ],
      },
      currency: usd,
      participantIds: ['alex', 'sam'],
      expenseId: 'shared-refund',
    })

    expect(balanceExpense.amount).toBe(-6000)
    expect(getExpenseObligations(balanceExpense)).toEqual([
      { from: 'alex', to: 'sam', amount: 3000 },
    ])
  })
})
