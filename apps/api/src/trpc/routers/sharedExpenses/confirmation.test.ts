import { describe, expect, it } from 'vitest'

import { expenseApiSchema } from '@spliit/domain'

import {
  openSharedExpenseConfirmation,
  openSharedExpenseConfirmationForAccount,
  sealSharedExpenseConfirmation,
} from './confirmation'

const expense = expenseApiSchema.parse({
  expenseDate: '2026-07-29T00:00:00.000Z',
  expenseTimeZone: 'UTC',
  title: 'Dinner',
  category: 'general',
  amount: 5000,
  paidBySplitMode: 'BY_AMOUNT',
  paidByList: [{ participant: 'p-alice', shares: 5000 }],
  paidFor: [
    { participant: 'p-alice', shares: 1 },
    { participant: 'p-bob', shares: 1 },
  ],
  isMultiPayer: false,
  splitMode: 'EVENLY',
  documents: [],
  recurrenceRule: 'NONE',
})

describe('shared-expense confirmation tokens', () => {
  it('seals and opens the exact create claims including idempotency request id', async () => {
    const token = await sealSharedExpenseConfirmation({
      kind: 'create',
      accountId: 'acct-a',
      sharedExpenseId: 'shared-1',
      expense,
      expenseId: null,
      expectedVersion: null,
      summary: 'Create shared expense Dinner',
    })

    const claims = await openSharedExpenseConfirmationForAccount(
      token,
      'acct-a',
    )
    expect(claims).toMatchObject({
      kind: 'create',
      accountId: 'acct-a',
      sharedExpenseId: 'shared-1',
      expenseId: null,
      expectedVersion: null,
      summary: 'Create shared expense Dinner',
    })
    expect(claims.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )
    expect(claims.expense?.amount).toBe(5000)
    expect(claims.expense?.expenseDate.toISOString()).toBe(
      '2026-07-29T00:00:00.000Z',
    )
  })

  it('binds the token to the account that prepared it', async () => {
    const token = await sealSharedExpenseConfirmation({
      kind: 'delete',
      accountId: 'acct-a',
      sharedExpenseId: 'shared-1',
      expense: null,
      expenseId: 'shared-1',
      expectedVersion: null,
      summary: 'Delete shared expense Dinner',
    })

    await expect(
      openSharedExpenseConfirmationForAccount(token, 'acct-b'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      openSharedExpenseConfirmation(`${token}tampered`),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
  })
})
