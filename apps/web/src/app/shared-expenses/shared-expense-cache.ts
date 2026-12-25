import type { QueryClient } from '@tanstack/react-query'
import { getQueryKey } from '@trpc/react-query'

import { trpc } from '@/trpc/client'

/** Drop the cached detail entry so Back/Forward cannot show deleted data. */
export function clearCachedSharedExpense(
  queryClient: QueryClient,
  sharedExpenseId: string,
) {
  queryClient.removeQueries({
    queryKey: getQueryKey(
      trpc.sharedExpenses.get,
      { sharedExpenseId },
      'query',
    ),
    exact: true,
  })
}

/** True when a tRPC error reports the shared expense no longer exists. */
export function isSharedExpenseNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const data = (error as { data?: { code?: string } | null }).data
  return data?.code === 'NOT_FOUND'
}
