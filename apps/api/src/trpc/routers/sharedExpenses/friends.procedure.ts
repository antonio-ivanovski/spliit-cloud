import { listShareableFriends } from '../../../lib/api/shared-expenses'
import { protectedProcedure } from '../../init'
import { listShareableFriendsOutputSchema } from '../../outputs/shared-expenses'

export const listShareableFriendsProcedure = protectedProcedure
  .output(listShareableFriendsOutputSchema)
  .query(async ({ ctx }) => {
    return listShareableFriends(ctx.auth.user.id)
  })
