import { z } from 'zod'

import { deleteSharedExpense } from '../../../lib/api/shared-expenses'
import { protectedProcedure } from '../../init'
import { deleteSharedExpenseOutputSchema } from '../../outputs/shared-expenses'

export const deleteSharedExpenseProcedure = protectedProcedure
  .input(z.object({ sharedExpenseId: z.string().min(1) }))
  .output(deleteSharedExpenseOutputSchema)
  .mutation(async ({ ctx, input }) => {
    return deleteSharedExpense({
      sharedExpenseId: input.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
  })
