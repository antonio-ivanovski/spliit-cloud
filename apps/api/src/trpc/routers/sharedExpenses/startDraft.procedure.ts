import { z } from 'zod'

import { createRequestIdSchema } from '../../../lib/api/idempotency'
import { startSharedExpenseDraft } from '../../../lib/api/shared-expenses'
import { protectedProcedure } from '../../init'
import { startSharedExpenseDraftOutputSchema } from '../../outputs/shared-expenses'

export const startSharedExpenseDraftProcedure = protectedProcedure
  .input(
    z.object({
      requestId: createRequestIdSchema,
      friendAccountIds: z.array(z.string().min(1)).min(1),
    }),
  )
  .output(startSharedExpenseDraftOutputSchema)
  .mutation(async ({ ctx, input }) => {
    return startSharedExpenseDraft({
      requestId: input.requestId,
      friendAccountIds: input.friendAccountIds,
      accountId: ctx.auth.user.id,
    })
  })
