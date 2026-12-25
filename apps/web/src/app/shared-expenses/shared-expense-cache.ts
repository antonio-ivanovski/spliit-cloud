import type { trpc } from '@/trpc/client'

type SharedExpenseUtils = ReturnType<typeof trpc.useUtils>

/** Drop the cached detail entry so Back/Forward cannot show deleted data. */
export function clearCachedSharedExpense(
  utils: SharedExpenseUtils,
  sharedExpenseId: string,
) {
  utils.sharedExpenses.get.setData({ sharedExpenseId }, () => undefined)
}

/** True when a tRPC error reports the shared expense no longer exists. */
export function isSharedExpenseNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const data = (error as { data?: { code?: string } | null }).data
  return data?.code === 'NOT_FOUND'
}
