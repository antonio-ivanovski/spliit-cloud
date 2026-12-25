import { z } from 'zod'

import { getSharedExpenseDetails } from '../../../lib/api/shared-expenses'
import { protectedProcedure } from '../../init'
import { getSharedExpenseOutputSchema } from '../../outputs/shared-expenses'

export const getSharedExpenseProcedure = protectedProcedure
  .input(z.object({ sharedExpenseId: z.string().min(1) }))
  .output(getSharedExpenseOutputSchema)
  .query(async ({ ctx, input }) => {
    return getSharedExpenseDetails({
      sharedExpenseId: input.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
  })
