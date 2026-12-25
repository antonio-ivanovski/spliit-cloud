import { z } from 'zod'

import { getSharedExpenseRecurrence } from '../../../../lib/api/shared-expenses/recurrence'
import { SPLIIT_SCOPES } from '../../../../lib/auth/scopes'
import { scopedSessionOrMcpProcedure } from '../../../init'
import { getSharedExpenseRecurrenceOutputSchema } from '../../../outputs/shared-expense-recurrence'

export const getSharedExpenseRecurrenceProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesRead,
)
  .input(z.object({ sharedExpenseId: z.string().min(1) }))
  .output(getSharedExpenseRecurrenceOutputSchema)
  .query(async ({ ctx, input }) => {
    return getSharedExpenseRecurrence({
      sharedExpenseId: input.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
  })
