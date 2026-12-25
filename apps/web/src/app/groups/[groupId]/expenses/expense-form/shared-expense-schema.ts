import { createExpenseFormInputSchema } from '@/lib/schemas'
import type { Currency } from '@spliit/domain'

/**
 * Shared expenses only support positive amounts: the server rejects zero and
 * negative amounts. Keep the existing form schema and add the shared-mode
 * constraint so negative input is blocked by normal field validation before any
 * request is sent.
 */
export function createSharedExpenseFormInputSchema(fallbackCurrency: Currency) {
  return createExpenseFormInputSchema(fallbackCurrency).superRefine(
    (values, ctx) => {
      if (Number(values.amount) < 0) {
        ctx.addIssue({
          code: 'custom',
          message: 'amountPositive',
          path: ['amount'],
        })
      }
    },
  )
}
