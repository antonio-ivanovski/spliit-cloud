import { describe, expect, it } from 'vitest'

import '../../../../test/mocks'
import { SPLIIT_SCOPES } from '../../../../lib/auth/scopes'
import { getMcpAudience } from '../../../../lib/auth/urls'
import { sharedExpenseRecurrenceRouter } from './index'

function oauthCaller(scopes: string[]) {
  return sharedExpenseRecurrenceRouter.createCaller({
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

describe('shared expense recurrence OAuth protections', () => {
  it('keeps schedule controls session-only even with every shared-expense scope', async () => {
    const caller = oauthCaller([
      SPLIIT_SCOPES.sharedExpensesRead,
      SPLIIT_SCOPES.sharedExpensesManage,
      SPLIIT_SCOPES.sharedExpensesDelete,
    ])
    const recurrence = {
      frequency: 'WEEKLY' as const,
      interval: 1,
      end: { type: 'INDEFINITE' as const },
    }

    await expect(
      caller.set({ sharedExpenseId: 'shared-1', recurrence }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      caller.pause({ sharedExpenseId: 'shared-1' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      caller.resume({ sharedExpenseId: 'shared-1' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      caller.cancel({ sharedExpenseId: 'shared-1' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })
})
