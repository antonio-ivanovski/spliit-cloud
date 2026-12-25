import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import { expenseApiSchema } from '@spliit/domain'

import { createRequestIdSchema } from '../../../lib/api/idempotency'
import { createSharedExpense } from '../../../lib/api/shared-expenses'
import { ConversionError } from '../../../lib/expense-conversion'
import { protectedProcedure } from '../../init'
import { createSharedExpenseOutputSchema } from '../../outputs/shared-expenses'

export const createSharedExpenseProcedure = protectedProcedure
  .input(
    z.object({
      sharedExpenseId: z.string().min(1),
      requestId: createRequestIdSchema,
      expense: expenseApiSchema,
    }),
  )
  .output(createSharedExpenseOutputSchema)
  .mutation(async ({ ctx, input }) => {
    try {
      return await createSharedExpense({
        sharedExpenseId: input.sharedExpenseId,
        requestId: input.requestId,
        expense: input.expense,
        accountId: ctx.auth.user.id,
      })
    } catch (err) {
      if (err instanceof ConversionError) {
        throw new TRPCError({
          code:
            err.code === 'PROVIDER_UNAVAILABLE' ? 'BAD_GATEWAY' : 'BAD_REQUEST',
          message: err.message,
        })
      }
      throw err
    }
  })
