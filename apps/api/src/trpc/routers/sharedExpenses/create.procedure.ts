import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import { expenseApiSchema } from '@spliit/domain'

import { createRequestIdSchema } from '../../../lib/api/idempotency'
import { createSharedExpense } from '../../../lib/api/shared-expenses'
import {
  assertSharedExpenseApprovalCurrent,
  isSharedExpenseCreateRequestCompleted,
  manualRatesFromSharedExpenseApproval,
  requireSharedExpenseApproval,
} from '../../../lib/api/shared-expenses/approval'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { ConversionError } from '../../../lib/expense-conversion'
import { protectedProcedure, scopedSessionOrMcpProcedure } from '../../init'
import { createSharedExpenseOutputSchema } from '../../outputs/shared-expenses'
import {
  openSharedExpenseConfirmationForAccount,
  sharedExpenseConfirmationTokenInputSchema,
} from './confirmation'

const sharedExpenseManualRatesSchema = z
  .array(
    z.object({
      destination: z.object({
        currency: z.string().trim().min(1).max(16),
        currencyCode: z.string().trim().min(1).max(16).nullable().optional(),
      }),
      rate: z.number().finite().positive(),
    }),
  )
  .max(32)
  .optional()

export const createSharedExpenseProcedure = protectedProcedure
  .input(
    z.object({
      sharedExpenseId: z.string().min(1),
      requestId: createRequestIdSchema,
      expense: expenseApiSchema,
      manualRates: sharedExpenseManualRatesSchema,
    }),
  )
  .output(createSharedExpenseOutputSchema)
  .mutation(async ({ ctx, input }) => {
    try {
      return await createSharedExpense({
        sharedExpenseId: input.sharedExpenseId,
        requestId: input.requestId,
        expense: input.expense,
        accountId: ctx.auth.user.id,
        ...(input.manualRates
          ? {
              manualRates: input.manualRates.map((manual) => ({
                destination: {
                  currency: manual.destination.currency,
                  currencyCode: manual.destination.currencyCode ?? null,
                },
                rate: manual.rate,
              })),
            }
          : {}),
      })
    } catch (err) {
      if (err instanceof ConversionError) {
        throw new TRPCError({
          code:
            err.code === 'PROVIDER_UNAVAILABLE' ? 'BAD_GATEWAY' : 'BAD_REQUEST',
          message: err.message,
        })
      }
      throw err
    }
  })

const confirmCreateOutputSchema = createSharedExpenseOutputSchema.extend({
  sharedExpenseId: z.string(),
})

export const confirmSharedExpenseProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesManage,
)
  .input(sharedExpenseConfirmationTokenInputSchema)
  .output(confirmCreateOutputSchema)
  .mutation(async ({ ctx, input }) => {
    const claims = await openSharedExpenseConfirmationForAccount(
      input.confirmationToken,
      ctx.auth.user.id,
    )
    if (claims.kind !== 'create' || !claims.expense) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'This preview is not a shared expense creation. Ask for a fresh preview.',
      })
    }
    const approval = requireSharedExpenseApproval(claims)
    const accountId = ctx.auth.user.id
    try {
      // A completed create must replay from idempotency without revalidating
      // against the now-published shared expense or fetching live FX again.
      const completed = await isSharedExpenseCreateRequestCompleted({
        accountId,
        requestId: claims.requestId,
      })
      if (!completed) {
        await assertSharedExpenseApprovalCurrent({
          accountId,
          sharedExpenseId: claims.sharedExpenseId,
          expected: approval,
          expense: claims.expense,
        })
      }
      // Keep the hash-relevant manual rates identical on first call and
      // idempotent replays; market rates stay EXCHANGE in the mutation.
      const manualRates = manualRatesFromSharedExpenseApproval(approval)
      const mutationArgs = {
        sharedExpenseId: claims.sharedExpenseId,
        requestId: claims.requestId,
        expense: claims.expense,
        accountId,
        ...(manualRates ? { manualRates } : {}),
        approval,
      }
      const result = await createSharedExpense(mutationArgs)
      return {
        sharedExpenseId: claims.sharedExpenseId,
        ...result,
      }
    } catch (err) {
      if (err instanceof ConversionError) {
        throw new TRPCError({
          code:
            err.code === 'PROVIDER_UNAVAILABLE' ? 'BAD_GATEWAY' : 'BAD_REQUEST',
          message: err.message,
        })
      }
      throw err
    }
  })
