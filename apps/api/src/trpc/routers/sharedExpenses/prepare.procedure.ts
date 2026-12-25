import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import { getSharedExpenseDetails } from '../../../lib/api/shared-expenses'
import { AssistantExpenseInputError } from '../../../lib/assistant/expense'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { ConversionError } from '../../../lib/expense-conversion'
import { scopedSessionOrMcpProcedure } from '../../init'
import {
  buildSharedExpenseDeletePreview,
  buildSharedExpensePreview,
  openSharedExpenseConfirmationForAccount,
  sealSharedExpenseConfirmation,
  sharedExpenseConfirmationTokenInputSchema,
  sharedExpenseDeletePreviewSchema,
  sharedExpensePreviewSchema,
  sharedExpensePrepareInputSchema,
} from './confirmation'

const prepareOutputSchema = z.object({
  preview: sharedExpensePreviewSchema,
  summary: z.string().min(1).max(4096),
  confirmationToken: z.string().min(20),
})

const prepareDeleteOutputSchema = z.object({
  preview: sharedExpenseDeletePreviewSchema,
  confirmationToken: z.string().min(20),
})

const reviewOutputSchema = z.object({
  kind: z.enum(['create', 'update', 'delete']),
  summary: z.string().min(1).max(4096),
})

export const prepareSharedExpenseProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesManage,
)
  .input(sharedExpensePrepareInputSchema)
  .output(prepareOutputSchema)
  .mutation(async ({ ctx, input }) => {
    const accountId = ctx.auth.user.id
    try {
      const details = await getSharedExpenseDetails({
        sharedExpenseId: input.sharedExpenseId,
        accountId,
      })
      if (!details.sharedExpense.canEdit) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You cannot edit this shared expense',
        })
      }
      const result = await buildSharedExpensePreview({
        details,
        input,
        accountId,
      })
      const confirmationToken = await sealSharedExpenseConfirmation({
        kind: result.operation,
        accountId,
        sharedExpenseId: details.sharedExpense.id,
        expense: result.expense,
        expenseId: result.expenseId,
        expectedVersion: result.expectedVersion,
        summary: result.summary,
        approval: result.approval,
      })
      return {
        preview: result.preview,
        summary: result.summary,
        confirmationToken,
      }
    } catch (error) {
      if (error instanceof AssistantExpenseInputError) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: error.message })
      }
      if (error instanceof ConversionError) {
        throw new TRPCError({
          code:
            error.code === 'PROVIDER_UNAVAILABLE'
              ? 'BAD_GATEWAY'
              : 'BAD_REQUEST',
          message: error.message,
        })
      }
      throw error
    }
  })

export const prepareDeleteSharedExpenseProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesDelete,
)
  .input(z.object({ sharedExpenseId: z.string().min(1) }))
  .output(prepareDeleteOutputSchema)
  .mutation(async ({ ctx, input }) => {
    const accountId = ctx.auth.user.id
    const details = await getSharedExpenseDetails({
      sharedExpenseId: input.sharedExpenseId,
      accountId,
    })
    if (!details.sharedExpense.canDelete) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You cannot delete this shared expense',
      })
    }
    const result = buildSharedExpenseDeletePreview({ details })
    const confirmationToken = await sealSharedExpenseConfirmation({
      kind: 'delete',
      accountId,
      sharedExpenseId: details.sharedExpense.id,
      expense: null,
      expenseId: details.sharedExpense.expenseId,
      expectedVersion: details.sharedExpense.expense?.version ?? null,
      summary: result.summary,
    })
    return { preview: result.preview, confirmationToken }
  })

export const reviewSharedExpenseProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesRead,
)
  .input(sharedExpenseConfirmationTokenInputSchema)
  .output(reviewOutputSchema)
  .mutation(async ({ ctx, input }) => {
    const claims = await openSharedExpenseConfirmationForAccount(
      input.confirmationToken,
      ctx.auth.user.id,
    )
    return { kind: claims.kind, summary: claims.summary }
  })
