import { z } from 'zod'

import { deleteSharedExpenseComment } from '../../../../lib/api/shared-expenses'
import { protectedProcedure } from '../../../init'
import { deleteExpenseCommentOutputSchema } from '../../../outputs/expense-comments'

export const deleteSharedExpenseCommentProcedure = protectedProcedure
  .input(
    z.object({
      sharedExpenseId: z.string().min(1),
      commentId: z.string().min(1),
    }),
  )
  .output(deleteExpenseCommentOutputSchema)
  .mutation(async ({ ctx, input }) => {
    return deleteSharedExpenseComment({
      sharedExpenseId: input.sharedExpenseId,
      commentId: input.commentId,
      accountId: ctx.auth.user.id,
    })
  })
