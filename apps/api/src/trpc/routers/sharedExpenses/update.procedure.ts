import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import { expenseApiSchema } from '@spliit/domain'

import {
  SharedExpenseVersionConflictError,
  updateSharedExpense,
} from '../../../lib/api/shared-expenses'
import {
  assertSharedExpenseApprovalCurrent,
  requireSharedExpenseApproval,
} from '../../../lib/api/shared-expenses/approval'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { ConversionError } from '../../../lib/expense-conversion'
import { protectedProcedure, scopedSessionOrMcpProcedure } from '../../init'
import { updateSharedExpenseOutputSchema } from '../../outputs/shared-expenses'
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

export const updateSharedExpenseProcedure = protectedProcedure
  .input(
    z.object({
      sharedExpenseId: z.string().min(1),
      expenseId: z.string().min(1),
      expectedVersion: z.number().int().positive(),
      expense: expenseApiSchema,
      manualRates: sharedExpenseManualRatesSchema,
    }),
  )
  .output(updateSharedExpenseOutputSchema)
  .mutation(async ({ ctx, input }) => {
    try {
      return await updateSharedExpense({
        sharedExpenseId: input.sharedExpenseId,
        expenseId: input.expenseId,
        expectedVersion: input.expectedVersion,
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
      if (err instanceof SharedExpenseVersionConflictError) {
        throw new TRPCError({ code: 'CONFLICT', message: err.message })
      }
      throw err
    }
  })

const confirmUpdateOutputSchema = updateSharedExpenseOutputSchema.extend({
  sharedExpenseId: z.string(),
})

export const confirmUpdateSharedExpenseProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesManage,
)
  .input(sharedExpenseConfirmationTokenInputSchema)
  .output(confirmUpdateOutputSchema)
  .mutation(async ({ ctx, input }) => {
    const claims = await openSharedExpenseConfirmationForAccount(
      input.confirmationToken,
      ctx.auth.user.id,
    )
    if (
      claims.kind !== 'update' ||
      !claims.expense ||
      !claims.expenseId ||
      claims.expectedVersion == null
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'This preview is not a shared expense update. Ask for a fresh preview.',
      })
    }
    const approval = requireSharedExpenseApproval(claims)
    const accountId = ctx.auth.user.id
    try {
      const { manualRates } = await assertSharedExpenseApprovalCurrent({
        accountId,
        sharedExpenseId: claims.sharedExpenseId,
        expected: approval,
        expense: claims.expense,
      })
      const mutationArgs = {
        sharedExpenseId: claims.sharedExpenseId,
        expenseId: claims.expenseId,
        expectedVersion: claims.expectedVersion,
        expense: claims.expense,
        accountId,
        ...(manualRates ? { manualRates } : {}),
        approval,
      }
      const result = await updateSharedExpense(mutationArgs)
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
      if (err instanceof SharedExpenseVersionConflictError) {
        throw new TRPCError({ code: 'CONFLICT', message: err.message })
      }
      throw err
    }
  })
