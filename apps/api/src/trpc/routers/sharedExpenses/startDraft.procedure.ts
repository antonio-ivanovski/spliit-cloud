import { z } from 'zod'

import { createRequestIdSchema } from '../../../lib/api/idempotency'
import { startSharedExpenseDraft } from '../../../lib/api/shared-expenses'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { scopedSessionOrMcpProcedure } from '../../init'
import { startSharedExpenseDraftOutputSchema } from '../../outputs/shared-expenses'

export const startSharedExpenseDraftProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesManage,
)
  .input(
    z
      .object({
        requestId: createRequestIdSchema,
        friendAccountIds: z.array(z.string().min(1)).optional(),
        friendGroupIds: z.array(z.string().min(1)).optional(),
        currencyCode: z.string().trim().nullable().optional(),
      })
      .refine(
        (value) =>
          (value.friendAccountIds?.length ?? 0) +
            (value.friendGroupIds?.length ?? 0) >
          0,
        { message: 'Select at least one friend' },
      ),
  )
  .output(startSharedExpenseDraftOutputSchema)
  .mutation(async ({ ctx, input }) => {
    return startSharedExpenseDraft({
      requestId: input.requestId,
      friendAccountIds: input.friendAccountIds,
      friendGroupIds: input.friendGroupIds,
      currencyCode: input.currencyCode,
      accountId: ctx.auth.user.id,
    })
  })
