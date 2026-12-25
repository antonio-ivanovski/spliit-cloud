import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import {
  deleteSharedExpense,
  getSharedExpenseDetails,
  SharedExpenseVersionConflictError,
} from '../../../lib/api/shared-expenses'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { protectedProcedure, scopedSessionOrMcpProcedure } from '../../init'
import { deleteSharedExpenseOutputSchema } from '../../outputs/shared-expenses'
import {
  openSharedExpenseConfirmationForAccount,
  sharedExpenseConfirmationTokenInputSchema,
} from './confirmation'

export const deleteSharedExpenseProcedure = protectedProcedure
  .input(z.object({ sharedExpenseId: z.string().min(1) }))
  .output(deleteSharedExpenseOutputSchema)
  .mutation(async ({ ctx, input }) => {
    return deleteSharedExpense({
      sharedExpenseId: input.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
  })

const confirmDeleteOutputSchema = z.object({
  sharedExpenseId: z.string(),
  deleted: z.boolean(),
})

export const confirmDeleteSharedExpenseProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesDelete,
)
  .input(sharedExpenseConfirmationTokenInputSchema)
  .output(confirmDeleteOutputSchema)
  .mutation(async ({ ctx, input }) => {
    const claims = await openSharedExpenseConfirmationForAccount(
      input.confirmationToken,
      ctx.auth.user.id,
    )
    if (claims.kind !== 'delete') {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'This preview is not a shared expense deletion. Ask for a fresh preview.',
      })
    }
    const details = await getSharedExpenseDetails({
      sharedExpenseId: claims.sharedExpenseId,
      accountId: ctx.auth.user.id,
    })
    if (
      details.sharedExpense.expenseId !== claims.expenseId ||
      (details.sharedExpense.expense?.version ?? null) !==
        claims.expectedVersion
    ) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'This expense changed while you were editing it',
      })
    }
    // Forward the sealed version identity so deleteSharedExpense repeats this
    // comparison atomically under its own row lock.
    try {
      await deleteSharedExpense({
        sharedExpenseId: claims.sharedExpenseId,
        accountId: ctx.auth.user.id,
        expectedExpenseId: claims.expenseId,
        expectedVersion: claims.expectedVersion,
      })
    } catch (err) {
      if (err instanceof SharedExpenseVersionConflictError) {
        throw new TRPCError({ code: 'CONFLICT', message: err.message })
      }
      throw err
    }
    return { sharedExpenseId: claims.sharedExpenseId, deleted: true }
  })
