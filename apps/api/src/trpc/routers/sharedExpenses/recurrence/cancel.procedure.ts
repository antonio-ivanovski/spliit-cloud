import { z } from 'zod'

import { cancelSharedExpenseRecurrence } from '../../../../lib/api/shared-expenses/recurrence'
import { protectedProcedure } from '../../../init'
import { cancelSharedExpenseRecurrenceOutputSchema } from '../../../outputs/shared-expense-recurrence'

export const cancelSharedExpenseRecurrenceProcedure = protectedProcedure
  .input(z.object({ sharedExpenseId: z.string().min(1) }))
  .output(cancelSharedExpenseRecurrenceOutputSchema)
  .mutation(async ({ ctx, input }) => {
    return cancelSharedExpenseRecurrence({
      sharedExpenseId: input.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
  })
