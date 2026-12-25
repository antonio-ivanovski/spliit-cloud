import { beforeEach, describe, expect, it, vi } from 'vitest'

import '../../../test/mocks'
import {
  deleteSharedExpense,
  getSharedExpenseDetails,
} from '../../../lib/api/shared-expenses'
import type * as SharedExpensesApi from '../../../lib/api/shared-expenses'
import { getMcpAudience } from '../../../lib/auth/urls'
import { sealSharedExpenseConfirmation } from './confirmation'
import { sharedExpensesRouter } from './index'

vi.mock('../../../lib/api/shared-expenses', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedExpensesApi>()
  return {
    ...actual,
    deleteSharedExpense: vi.fn(),
    getSharedExpenseDetails: vi.fn(),
  }
})

function oauthCaller() {
  return sharedExpensesRouter.createCaller({
    auth: {
      credentialKind: 'oauth',
      accessToken: 'redacted',
      scopes: ['spliit:shared-expenses:delete'],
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

async function deleteToken(args: {
  expenseId: string | null
  expectedVersion: number | null
}) {
  return sealSharedExpenseConfirmation({
    kind: 'delete',
    accountId: 'acct-oauth',
    sharedExpenseId: 'shared-1',
    expense: null,
    expenseId: args.expenseId,
    expectedVersion: args.expectedVersion,
    summary: 'Delete shared expense Dinner',
  })
}

beforeEach(() => {
  vi.mocked(getSharedExpenseDetails).mockReset()
  vi.mocked(deleteSharedExpense).mockReset()
})

describe('shared expense confirmed delete version guard', () => {
  it('rejects a stale confirmed delete when the expense version changed', async () => {
    vi.mocked(getSharedExpenseDetails).mockResolvedValue({
      sharedExpense: {
        expenseId: 'shared-1',
        expense: { version: 2 },
      },
    } as never)
    const confirmationToken = await deleteToken({
      expenseId: 'shared-1',
      expectedVersion: 1,
    })

    await expect(
      oauthCaller().confirmDelete({ confirmationToken }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(deleteSharedExpense).not.toHaveBeenCalled()
  })

  it('rejects a draft delete confirmation after the draft was published', async () => {
    vi.mocked(getSharedExpenseDetails).mockResolvedValue({
      sharedExpense: {
        expenseId: 'shared-1',
        expense: { version: 1 },
      },
    } as never)
    const confirmationToken = await deleteToken({
      expenseId: null,
      expectedVersion: null,
    })

    await expect(
      oauthCaller().confirmDelete({ confirmationToken }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(deleteSharedExpense).not.toHaveBeenCalled()
  })

  it('forwards the sealed identity to the mutation for atomic rechecking', async () => {
    vi.mocked(getSharedExpenseDetails).mockResolvedValue({
      sharedExpense: {
        expenseId: 'shared-1',
        expense: { version: 1 },
      },
    } as never)
    vi.mocked(deleteSharedExpense).mockResolvedValue({})
    const confirmationToken = await deleteToken({
      expenseId: 'shared-1',
      expectedVersion: 1,
    })

    await expect(
      oauthCaller().confirmDelete({ confirmationToken }),
    ).resolves.toEqual({ sharedExpenseId: 'shared-1', deleted: true })
    expect(deleteSharedExpense).toHaveBeenCalledWith({
      sharedExpenseId: 'shared-1',
      accountId: 'acct-oauth',
      expectedExpenseId: 'shared-1',
      expectedVersion: 1,
    })
  })
})
