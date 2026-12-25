import { z } from 'zod'

import { resumeSharedExpenseRecurrence } from '../../../../lib/api/shared-expenses/recurrence'
import { protectedProcedure } from '../../../init'
import { resumeSharedExpenseRecurrenceOutputSchema } from '../../../outputs/shared-expense-recurrence'

export const resumeSharedExpenseRecurrenceProcedure = protectedProcedure
  .input(z.object({ sharedExpenseId: z.string().min(1) }))
  .output(resumeSharedExpenseRecurrenceOutputSchema)
  .mutation(async ({ ctx, input }) => {
    return resumeSharedExpenseRecurrence({
      sharedExpenseId: input.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
  })
