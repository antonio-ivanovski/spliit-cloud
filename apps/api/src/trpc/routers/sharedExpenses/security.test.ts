import { describe, expect, it } from 'vitest'

import { expenseApiSchema } from '@spliit/domain'

import '../../../test/mocks'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { getMcpAudience } from '../../../lib/auth/urls'
import { sharedExpensesRouter } from './index'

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

function oauthCaller(scopes: string[]) {
  return sharedExpensesRouter.createCaller({
    auth: {
      credentialKind: 'oauth',
      accessToken: 'redacted',
      scopes,
      audiences: [getMcpAudience() ?? 'http://localhost:3002/mcp'],
      user: {
        id: 'acct-oauth',
        email: 'oauth@example.com',
        emailVerified: true,
        name: 'OAuth',
      },
      session: { id: 'oauth-session' },
    },
  } as never)
}

const writeScopes = [
  SPLIIT_SCOPES.sharedExpensesRead,
  SPLIIT_SCOPES.sharedExpensesManage,
  SPLIIT_SCOPES.sharedExpensesDelete,
]

describe('shared expense OAuth write bypass protections', () => {
  it('keeps raw create/update/delete/deleteDraft session-only', async () => {
    const caller = oauthCaller(writeScopes)

    await expect(
      caller.create({
        sharedExpenseId: 'shared-1',
        requestId: '8b7a4c2e-3f81-4d63-9c4f-2a6f9c8d1e2f',
        expense,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      caller.update({
        sharedExpenseId: 'shared-1',
        expenseId: 'shared-1',
        expectedVersion: 1,
        expense,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      caller.delete({ sharedExpenseId: 'shared-1' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      caller.deleteDraft({ sharedExpenseId: 'shared-1' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('allows OAuth only through the sealed preview/review/confirm procedures', async () => {
    const caller = oauthCaller(writeScopes)
    const token = 'x'.repeat(24)

    await expect(
      caller.confirmCreate({ confirmationToken: token }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    await expect(
      caller.confirmUpdate({ confirmationToken: token }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    await expect(
      caller.confirmDelete({ confirmationToken: token }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    await expect(
      caller.review({ confirmationToken: token }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })

    const procedures = sharedExpensesRouter._def.procedures
    for (const key of [
      'prepare',
      'prepareDelete',
      'review',
      'confirmCreate',
      'confirmUpdate',
      'confirmDelete',
    ]) {
      expect(procedures[key]).toBeDefined()
    }
  })

  it('rejects an OAuth token that lacks the shared-expense write scope', async () => {
    const caller = oauthCaller(['spliit:groups:read'])
    await expect(
      caller.confirmDelete({ confirmationToken: 'x'.repeat(24) }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})
