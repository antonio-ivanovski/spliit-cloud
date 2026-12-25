import { z } from 'zod'

import { getSharedExpenseSettlementAwareness } from '../../../lib/api/shared-expenses/settlement-awareness'
import { protectedProcedure } from '../../init'
import { sharedExpenseSettlementAwarenessOutputSchema } from '../../outputs/shared-expense-settlement-awareness'

export const sharedExpenseSettlementAwarenessInputSchema = z.object({
  sharedExpenseId: z.string().min(1),
})

/**
 * Account-only settlement awareness for a shared expense detail. The caller's
 * account comes exclusively from the authenticated session context; input
 * cannot select another account. This is session-only (not exposed to MCP/OAuth
 * clients) because pair nets read ordinary friend-ledger balances.
 */
export const getSharedExpenseSettlementAwarenessProcedure = protectedProcedure
  .input(sharedExpenseSettlementAwarenessInputSchema)
  .output(sharedExpenseSettlementAwarenessOutputSchema)
  .query(async ({ ctx, input }) => {
    return getSharedExpenseSettlementAwareness({
      sharedExpenseId: input.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
  })

/** Short alias matching the file name for router wiring. */
export const settlementAwarenessProcedure =
  getSharedExpenseSettlementAwarenessProcedure
