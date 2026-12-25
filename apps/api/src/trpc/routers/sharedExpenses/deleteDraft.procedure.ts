import { z } from 'zod'

import { deleteSharedExpenseDraft } from '../../../lib/api/shared-expenses'
import { protectedProcedure } from '../../init'
import { deleteSharedExpenseOutputSchema } from '../../outputs/shared-expenses'

export const deleteSharedExpenseDraftProcedure = protectedProcedure
  .input(z.object({ sharedExpenseId: z.string().min(1) }))
  .output(deleteSharedExpenseOutputSchema)
  .mutation(async ({ ctx, input }) => {
    return deleteSharedExpenseDraft({
      sharedExpenseId: input.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
  })
