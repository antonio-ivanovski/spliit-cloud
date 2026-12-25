import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import { expenseApiSchema } from '@spliit/domain'

import {
  SharedExpenseVersionConflictError,
  updateSharedExpense,
} from '../../../lib/api/shared-expenses'
import { ConversionError } from '../../../lib/expense-conversion'
import { protectedProcedure } from '../../init'
import { updateSharedExpenseOutputSchema } from '../../outputs/shared-expenses'

export const updateSharedExpenseProcedure = protectedProcedure
  .input(
    z.object({
      sharedExpenseId: z.string().min(1),
      expenseId: z.string().min(1),
      expectedVersion: z.number().int().positive(),
      expense: expenseApiSchema,
    }),
  )
  .output(updateSharedExpenseOutputSchema)
  .mutation(async ({ ctx, input }) => {
    try {
      return await updateSharedExpense({
        sharedExpenseId: input.sharedExpenseId,
        expenseId: input.expenseId,
        expectedVersion: input.expectedVersion,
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
      if (err instanceof SharedExpenseVersionConflictError) {
        throw new TRPCError({ code: 'CONFLICT', message: err.message })
      }
      throw err
    }
  })
