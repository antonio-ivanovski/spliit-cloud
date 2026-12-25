import { z } from 'zod'

import { createRequestIdSchema } from '../../../../lib/api/idempotency'
import { createSharedExpenseComment } from '../../../../lib/api/shared-expenses'
import { protectedProcedure } from '../../../init'
import { createExpenseCommentOutputSchema } from '../../../outputs/expense-comments'

export const createSharedExpenseCommentProcedure = protectedProcedure
  .input(
    z.object({
      sharedExpenseId: z.string().min(1),
      requestId: createRequestIdSchema,
      body: z.string().trim().min(1).max(500),
    }),
  )
  .output(createExpenseCommentOutputSchema)
  .mutation(async ({ ctx, input }) => {
    return createSharedExpenseComment({
      sharedExpenseId: input.sharedExpenseId,
      requestId: input.requestId,
      body: input.body,
      accountId: ctx.auth.user.id,
      accountName: ctx.auth.user.name,
    })
  })
