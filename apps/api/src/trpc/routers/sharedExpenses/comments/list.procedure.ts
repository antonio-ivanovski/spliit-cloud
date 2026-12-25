import { z } from 'zod'

import { listSharedExpenseComments } from '../../../../lib/api/shared-expenses'
import { protectedProcedure } from '../../../init'
import { listExpenseCommentsOutputSchema } from '../../../outputs/expense-comments'

export const listSharedExpenseCommentsProcedure = protectedProcedure
  .input(z.object({ sharedExpenseId: z.string().min(1) }))
  .output(listExpenseCommentsOutputSchema)
  .query(async ({ ctx, input }) => {
    return listSharedExpenseComments({
      sharedExpenseId: input.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
  })
