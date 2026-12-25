import { z } from 'zod'

import { listSharedExpensesForFriend } from '../../../lib/api/shared-expenses'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { scopedSessionOrMcpProcedure } from '../../init'
import { listSharedExpensesForFriendOutputSchema } from '../../outputs/shared-expenses'

export const listSharedExpensesForFriendProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesRead,
)
  .input(z.object({ friendAccountId: z.string().min(1) }))
  .output(listSharedExpensesForFriendOutputSchema)
  .query(async ({ ctx, input }) => {
    return listSharedExpensesForFriend({
      accountId: ctx.auth.user.id,
      friendAccountId: input.friendAccountId,
    })
  })
