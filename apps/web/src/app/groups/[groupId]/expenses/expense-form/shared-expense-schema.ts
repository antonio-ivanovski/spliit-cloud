import { createExpenseFormInputSchema } from '@/lib/schemas'
import { isSettlementCategory, type Currency } from '@spliit/domain'

/**
 * Shared expenses can carry positive purchases or negative refunds/income, but
 * never settlement entries. Zero amounts remain invalid through the base form
 * schema.
 */
export function createSharedExpenseFormInputSchema(fallbackCurrency: Currency) {
  return createExpenseFormInputSchema(fallbackCurrency).superRefine(
    (values, ctx) => {
      if (isSettlementCategory(values.category)) {
        ctx.addIssue({
          code: 'custom',
          message: 'sharedSettlementNotAllowed',
          path: ['category'],
        })
      }
    },
  )
}
