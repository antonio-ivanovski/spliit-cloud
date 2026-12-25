import { describe, expect, it } from 'vitest'

import { getCurrencyFromGroup } from '@spliit/domain'

import {
  buildSharedExpenseFxPreviewInput,
  type SharedExpenseFxStoredExpense,
} from './preview-input-adapter'

const usd = getCurrencyFromGroup({ currency: '$', currencyCode: 'USD' })

describe('buildSharedExpenseFxPreviewInput', () => {
  it('derives obligations in the form currency and builds the expense date from watched values', () => {
    const input = buildSharedExpenseFxPreviewInput({
      sharedExpenseId: 'shared-1',
      expenseId: 'shared-exp-1',
      values: {
        amount: 40,
        expenseDay: '2026-01-15',
        expenseTime: '12:30',
        expenseTimeZone: 'UTC',
        originalCurrency: 'EUR',
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: 'alex', shares: 40 }],
        paidFor: [
          { participant: 'alex', shares: 20 },
          { participant: 'sam', shares: 20 },
        ],
      },
      ledgerCurrency: usd,
      participants: [
        {
          id: 'alex',
          name: 'Alex',
          account: { id: 'acct-alex' },
          canAssign: true,
        },
        { id: 'sam', name: 'Sam', accountId: 'acct-sam', canAssign: true },
      ],
      currentParticipantId: 'alex',
      fallbackDestinations: [{ currency: '£', currencyCode: 'GBP' }],
    })

    expect(input.sharedExpenseId).toBe('shared-1')
    expect(input.originalCurrencyCode).toBe('EUR')
    expect(input.expenseDate.toISOString()).toBe('2026-01-15T12:30:00.000Z')
    // 20.00 EUR, not 20.00 USD cents.
    expect(input.obligations).toEqual([
      { from: 'sam', to: 'alex', amount: 2000 },
    ])
    expect(input.participants[0]).toMatchObject({
      id: 'alex',
      name: 'Alex',
      accountId: 'acct-alex',
    })
    expect(input.currentParticipantId).toBe('alex')
    expect(input.fallbackDestinations).toEqual([
      { currency: '£', currencyCode: 'GBP' },
    ])
    expect(input.editBaseline).toBeNull()
  })

  it('filters removed participants from live and baseline obligations', () => {
    const participants = [
      { id: 'alex', name: 'Alex', canAssign: true },
      { id: 'sam', name: 'Sam', removed: true, canAssign: true },
      { id: 'jo', name: 'Jo', canAssign: true },
    ]
    const baselineExpense: SharedExpenseFxStoredExpense = {
      id: 'shared-exp-1',
      amount: 3000,
      expenseDate: new Date('2026-01-10T10:00:00.000Z'),
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      originalAmount: 3000,
      originalCurrency: 'EUR',
      conversionRate: 1,
      conversionSource: 'CUSTOM',
      paidByList: [{ ledgerParticipantId: 'alex', shares: 3000 }],
      paidFor: [
        { ledgerParticipantId: 'alex', shares: 1000 },
        { ledgerParticipantId: 'sam', shares: 1000 },
        { ledgerParticipantId: 'jo', shares: 1000 },
      ],
      items: [],
      itemizedRemainder: null,
    }
    const input = buildSharedExpenseFxPreviewInput({
      sharedExpenseId: 'shared-1',
      values: {
        amount: 30,
        expenseDay: '2026-01-15',
        expenseTime: '10:00',
        expenseTimeZone: 'UTC',
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: 'alex', shares: 30 }],
        paidFor: [
          { participant: 'alex', shares: 1 },
          { participant: 'sam', shares: 1 },
          { participant: 'jo', shares: 1 },
        ],
      },
      ledgerCurrency: usd,
      participants,
      baselineExpense,
    })

    expect(input.obligations).toEqual([
      { from: 'jo', to: 'alex', amount: 1000 },
    ])
    expect(input.editBaseline).toMatchObject({
      originalCurrencyCode: 'EUR',
      expenseDate: new Date('2026-01-10T10:00:00.000Z'),
      obligations: [{ from: 'jo', to: 'alex', amount: 1000 }],
    })
  })

  it('keeps incomplete dates and zero amounts safe defaults and falls back to ledger currency for baseline', () => {
    const input = buildSharedExpenseFxPreviewInput({
      sharedExpenseId: 'shared-1',
      values: { amount: 0, originalCurrency: null },
      ledgerCurrency: usd,
      participants: [{ id: 'alex', name: 'Alex' }],
      baselineExpense: {
        id: 'shared-exp-1',
        amount: 0,
        expenseDate: new Date('2026-01-10T10:00:00.000Z'),
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        originalCurrency: null,
        conversionRate: null,
        paidByList: [],
        paidFor: [],
        items: [],
        itemizedRemainder: null,
      },
    })

    expect(Number.isNaN(input.expenseDate.getTime())).toBe(true)
    expect(input.originalCurrencyCode).toBe('USD')
    expect(input.obligations).toEqual([])
    expect(input.editBaseline?.originalCurrencyCode).toBe('USD')
    expect(input.editBaseline?.obligations).toEqual([])
  })
})
