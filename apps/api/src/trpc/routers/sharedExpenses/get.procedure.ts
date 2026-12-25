import { z } from 'zod'

import { getSharedExpenseDetails } from '../../../lib/api/shared-expenses'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { scopedSessionOrMcpProcedure } from '../../init'
import { getSharedExpenseOutputSchema } from '../../outputs/shared-expenses'

export const getSharedExpenseProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesRead,
)
  .input(z.object({ sharedExpenseId: z.string().min(1) }))
  .output(getSharedExpenseOutputSchema)
  .query(async ({ ctx, input }) => {
    return getSharedExpenseDetails({
      sharedExpenseId: input.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
  })
