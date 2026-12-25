import { z } from 'zod'

import { recurrenceConfigSchema } from '@spliit/domain'

import { setSharedExpenseRecurrence } from '../../../../lib/api/shared-expenses/recurrence'
import { protectedProcedure } from '../../../init'
import { setSharedExpenseRecurrenceOutputSchema } from '../../../outputs/shared-expense-recurrence'

export const setSharedExpenseRecurrenceProcedure = protectedProcedure
  .input(
    z.object({
      sharedExpenseId: z.string().min(1),
      recurrence: recurrenceConfigSchema,
    }),
  )
  .output(setSharedExpenseRecurrenceOutputSchema)
  .mutation(async ({ ctx, input }) => {
    return setSharedExpenseRecurrence({
      sharedExpenseId: input.sharedExpenseId,
      config: input.recurrence,
      accountId: ctx.auth.user.id,
    })
  })
