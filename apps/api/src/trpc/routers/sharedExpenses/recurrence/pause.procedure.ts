import { z } from 'zod'

import { pauseSharedExpenseRecurrence } from '../../../../lib/api/shared-expenses/recurrence'
import { protectedProcedure } from '../../../init'
import { pauseSharedExpenseRecurrenceOutputSchema } from '../../../outputs/shared-expense-recurrence'

export const pauseSharedExpenseRecurrenceProcedure = protectedProcedure
  .input(z.object({ sharedExpenseId: z.string().min(1) }))
  .output(pauseSharedExpenseRecurrenceOutputSchema)
  .mutation(async ({ ctx, input }) => {
    return pauseSharedExpenseRecurrence({
      sharedExpenseId: input.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
  })
