import { listShareableFriends } from '../../../lib/api/shared-expenses'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { scopedSessionOrMcpProcedure } from '../../init'
import { listShareableFriendsOutputSchema } from '../../outputs/shared-expenses'

export const listShareableFriendsProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesRead,
)
  .output(listShareableFriendsOutputSchema)
  .query(async ({ ctx }) => {
    return listShareableFriends(ctx.auth.user.id)
  })
