import { z } from 'zod'

import { listSharedExpenses } from '../../../lib/api/shared-expenses/all-expenses'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { scopedSessionOrMcpProcedure } from '../../init'
import { listSharedExpensesOutputSchema } from '../../outputs/shared-expenses-list'

const listSharedExpensesInputSchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  query: z.string().optional(),
  friendGroupId: z.string().min(1).optional(),
  sortBy: z.enum(['expenseDate', 'createdAt', 'amount']).default('expenseDate'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
})

export const listSharedExpensesProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesRead,
)
  .input(listSharedExpensesInputSchema)
  .output(listSharedExpensesOutputSchema)
  .query(async ({ ctx, input }) => {
    return listSharedExpenses({
      accountId: ctx.auth.user.id,
      ...input,
    })
  })
