import { describe, expect, it } from 'vitest'

import {
  buildExpenseFormDefaults,
  getAssignableParticipants,
} from '@/app/groups/[groupId]/expenses/expense-form/default-values'
import { createSharedExpenseFormInputSchema } from '@/app/groups/[groupId]/expenses/expense-form/shared-expense-schema'
import { getCurrencyFromGroup } from '@spliit/domain'

import { buildSharedExpenseGroup } from './shared-expense-group'
import type { SharedExpenseDetails } from './shared-expense-group'

const usd = getCurrencyFromGroup({ currency: '$', currencyCode: 'USD' })

function sharedExpense(
  overrides?: Partial<SharedExpenseDetails>,
): SharedExpenseDetails {
  return {
    id: 'shared-1',
    ledgerId: 'ledger-1',
    expenseId: null,
    currency: '$',
    currencyCode: 'USD',
    createdByAccountId: 'me',
    isDraft: true,
    canEdit: true,
    canDelete: true,
    fxSnapshots: [],
    participants: [
      {
        id: 'lp-1',
        accountId: 'me',
        name: 'Alex',
        image: null,
        removed: false,
        pending: false,
      },
      {
        id: 'lp-2',
        accountId: 'peer',
        name: 'Sam',
        image: null,
        removed: false,
        pending: false,
      },
      {
        id: 'lp-removed',
        accountId: 'gone',
        name: 'Former member',
        image: null,
        removed: true,
        pending: false,
      },
    ],
    expense: null,
    activities: [],
    ...overrides,
  }
}

describe('shared expense form defaults and validation', () => {
  it('keeps paid-for/paid-by defaults on assignable participants only', () => {
    const group = buildSharedExpenseGroup(sharedExpense())
    const defaults = buildExpenseFormDefaults({
      isCreate: true,
      searchParams: { amount: '1200', title: 'Dinner' } as never,
      group,
      groupCurrency: usd,
      currentLedgerParticipantId: 'lp-1',
      settlementTitle: 'Settlement',
      today: new Date('2026-06-01T12:00:00.000Z'),
      now: new Date('2026-06-01T12:00:00.000Z'),
      timeZone: 'UTC',
    })

    expect(getAssignableParticipants(group).map((p) => p.id)).toEqual([
      'lp-1',
      'lp-2',
    ])
    expect(defaults.paidByList).toEqual([{ participant: 'lp-1', shares: 12 }])
    expect(defaults.paidFor).toEqual([
      { participant: 'lp-1', shares: 1 },
      { participant: 'lp-2', shares: 1 },
    ])
    expect(defaults.category).toBe('general')
    expect(
      createSharedExpenseFormInputSchema(usd).safeParse(defaults).success,
    ).toBe(true)
  })

  it('accepts negative refund/income amounts in shared mode', () => {
    const schema = createSharedExpenseFormInputSchema(usd)
    const group = buildSharedExpenseGroup(sharedExpense())
    const defaults = buildExpenseFormDefaults({
      isCreate: true,
      searchParams: { amount: '1200', title: 'Dinner' } as never,
      group,
      groupCurrency: usd,
      currentLedgerParticipantId: 'lp-1',
      settlementTitle: 'Settlement',
      today: new Date('2026-06-01T12:00:00.000Z'),
      now: new Date('2026-06-01T12:00:00.000Z'),
      timeZone: 'UTC',
    })

    const result = schema.safeParse({
      ...defaults,
      amount: -12,
      paidByList: [{ participant: 'lp-1', shares: -12 }],
      paidFor: [
        { participant: 'lp-1', shares: 1 },
        { participant: 'lp-2', shares: 1 },
      ],
    })

    expect(result.success).toBe(true)
  })

  it('accepts the income category but rejects settlements in shared mode', () => {
    const schema = createSharedExpenseFormInputSchema(usd)
    const group = buildSharedExpenseGroup(sharedExpense())
    const defaults = buildExpenseFormDefaults({
      isCreate: true,
      searchParams: { amount: '1200', title: 'Dinner' } as never,
      group,
      groupCurrency: usd,
      currentLedgerParticipantId: 'lp-1',
      settlementTitle: 'Settlement',
      today: new Date('2026-06-01T12:00:00.000Z'),
      now: new Date('2026-06-01T12:00:00.000Z'),
      timeZone: 'UTC',
    })

    expect(schema.safeParse({ ...defaults, category: 'income' }).success).toBe(
      true,
    )
    const settlement = schema.safeParse({ ...defaults, category: 'settlement' })
    expect(settlement.success).toBe(false)
    if (!settlement.success) {
      expect(settlement.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ['category'],
            message: 'sharedSettlementNotAllowed',
          }),
        ]),
      )
    }
  })
})
