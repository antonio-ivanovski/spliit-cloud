import { z } from 'zod'

import { listSharedExpensesForFriend } from '../../../lib/api/shared-expenses'
import { protectedProcedure } from '../../init'
import { listSharedExpensesForFriendOutputSchema } from '../../outputs/shared-expenses'

export const listSharedExpensesForFriendProcedure = protectedProcedure
  .input(z.object({ friendAccountId: z.string().min(1) }))
  .output(listSharedExpensesForFriendOutputSchema)
  .query(async ({ ctx, input }) => {
    return listSharedExpensesForFriend({
      accountId: ctx.auth.user.id,
      friendAccountId: input.friendAccountId,
    })
  })
