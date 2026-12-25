import { describe, expect, it, vi } from 'vitest'

import { getMcpAudience } from '../../../lib/auth/urls'
import { createTRPCRouter } from '../../init'
import { getSharedExpenseSettlementAwarenessProcedure } from './settlementAwareness.procedure'

const mocks = vi.hoisted(() => ({
  getSharedExpenseSettlementAwareness: vi.fn(),
}))

vi.mock('../../../lib/api/shared-expenses/settlement-awareness', () => ({
  getSharedExpenseSettlementAwareness:
    mocks.getSharedExpenseSettlementAwareness,
}))

const router = createTRPCRouter({
  get: getSharedExpenseSettlementAwarenessProcedure,
})

const result = {
  sharedExpenseId: 'shared-1',
  currency: '$',
  currencyCode: 'USD',
  pairs: [],
}

function sessionCaller(accountId = 'acct-a') {
  return router.createCaller({
    auth: {
      session: { id: `sess-${accountId}` },
      user: {
        id: accountId,
        email: `${accountId}@example.com`,
        emailVerified: true,
        name: 'Viewer',
        image: null,
      },
    },
  } as never)
}

function oauthCaller(scopes: string[]) {
  return router.createCaller({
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

describe('getSharedExpenseSettlementAwarenessProcedure', () => {
  it('binds the query to the authenticated account and ignores an input accountId', async () => {
    mocks.getSharedExpenseSettlementAwareness.mockReset()
    mocks.getSharedExpenseSettlementAwareness.mockResolvedValue(result)

    await expect(
      sessionCaller('acct-a').get({
        sharedExpenseId: 'shared-1',
        accountId: 'acct-b',
      } as never),
    ).resolves.toEqual(result)
    expect(mocks.getSharedExpenseSettlementAwareness).toHaveBeenCalledWith({
      sharedExpenseId: 'shared-1',
      accountId: 'acct-a',
    })
  })

  it('requires authentication', async () => {
    mocks.getSharedExpenseSettlementAwareness.mockReset()
    const caller = router.createCaller({ auth: null } as never)

    await expect(
      caller.get({ sharedExpenseId: 'shared-1' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(mocks.getSharedExpenseSettlementAwareness).not.toHaveBeenCalled()
  })

  it('rejects OAuth/MCP callers even when they carry the shared-expense read scope', async () => {
    mocks.getSharedExpenseSettlementAwareness.mockReset()

    await expect(
      oauthCaller([
        'spliit:shared-expenses:read',
        'spliit:shared-expenses:manage',
      ]).get({ sharedExpenseId: 'shared-1' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(mocks.getSharedExpenseSettlementAwareness).not.toHaveBeenCalled()
  })
})
