import { QueryClient } from '@tanstack/react-query'
import { getQueryKey } from '@trpc/react-query'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/trpc/client', () => {
  const procedure = (path: string[]) => ({ _def: () => ({ path }) })
  return {
    trpc: {
      sharedExpenses: {
        get: procedure(['sharedExpenses', 'get']),
        listForFriend: procedure(['sharedExpenses', 'listForFriend']),
      },
    },
  }
})

import { trpc } from '@/trpc/client'

import { clearCachedSharedExpense } from './shared-expense-cache'

describe('clearCachedSharedExpense', () => {
  it('removes only the deleted detail entry from the TanStack cache', () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity } },
    })
    try {
      const deletedKey = getQueryKey(
        trpc.sharedExpenses.get,
        { sharedExpenseId: 'shared-deleted' },
        'query',
      )
      const siblingDetailKey = getQueryKey(
        trpc.sharedExpenses.get,
        { sharedExpenseId: 'shared-sibling' },
        'query',
      )
      const listKey = getQueryKey(
        trpc.sharedExpenses.listForFriend,
        { friendAccountId: 'friend-1' },
        'query',
      )
      const deletedDetail = { sharedExpense: { id: 'shared-deleted' } }
      const siblingDetail = { sharedExpense: { id: 'shared-sibling' } }
      const list = { sharedExpenses: [] }

      queryClient.setQueryData(deletedKey, deletedDetail)
      queryClient.setQueryData(siblingDetailKey, siblingDetail)
      queryClient.setQueryData(listKey, list)

      clearCachedSharedExpense(queryClient, 'shared-deleted')

      expect(queryClient.getQueryData(deletedKey)).toBeUndefined()
      expect(
        queryClient.getQueryCache().find({
          queryKey: deletedKey,
          exact: true,
        }),
      ).toBeUndefined()
      expect(queryClient.getQueryData(siblingDetailKey)).toEqual(siblingDetail)
      expect(queryClient.getQueryData(listKey)).toEqual(list)
    } finally {
      queryClient.clear()
    }
  })
})
