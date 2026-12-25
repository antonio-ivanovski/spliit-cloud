import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import { SharedExpenseVersionConflictError } from '../../../lib/api/shared-expenses'
import {
  confirmSharedExpenseParticipantChange,
  getSharedExpenseParticipantManagerState,
  prepareSharedExpenseParticipantChange,
} from '../../../lib/api/shared-expenses/participant-management'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { ConversionError } from '../../../lib/expense-conversion'
import { createTRPCRouter, scopedSessionOrMcpProcedure } from '../../init'
import {
  confirmSharedExpenseParticipantsOutputSchema,
  prepareSharedExpenseParticipantsOutputSchema,
  sharedExpenseParticipantManagerStateOutputSchema,
} from '../../outputs/shared-expense-participants'

const participantTargetRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('participant'), id: z.string().min(1) }),
  z.object({ kind: z.literal('friendGroup'), id: z.string().min(1) }),
])

const reallocationInstructionSchema = z.object({
  fromParticipantId: z.string().min(1),
  to: z.array(participantTargetRefSchema).min(1).max(100),
})

export const prepareSharedExpenseParticipantsInputSchema = z.object({
  sharedExpenseId: z.string().min(1),
  expectedVersion: z.number().int().positive().nullable(),
  addFriendGroupIds: z.array(z.string().min(1)).max(50).default([]),
  removeParticipantIds: z.array(z.string().min(1)).max(50).default([]),
  reallocation: z
    .object({
      paidBy: z.array(reallocationInstructionSchema).max(50).default([]),
      paidFor: z.array(reallocationInstructionSchema).max(50).default([]),
      includeAddedInPaidFor: z.boolean().default(false),
    })
    .default({ paidBy: [], paidFor: [], includeAddedInPaidFor: false }),
})

export const getSharedExpenseParticipantsProcedure =
  scopedSessionOrMcpProcedure(SPLIIT_SCOPES.sharedExpensesRead)
    .input(z.object({ sharedExpenseId: z.string().min(1) }))
    .output(sharedExpenseParticipantManagerStateOutputSchema)
    .query(async ({ ctx, input }) => {
      return getSharedExpenseParticipantManagerState({
        sharedExpenseId: input.sharedExpenseId,
        accountId: ctx.auth.user.id,
      })
    })

export const prepareSharedExpenseParticipantsProcedure =
  scopedSessionOrMcpProcedure(SPLIIT_SCOPES.sharedExpensesManage)
    .input(prepareSharedExpenseParticipantsInputSchema)
    .output(prepareSharedExpenseParticipantsOutputSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        return await prepareSharedExpenseParticipantChange({
          sharedExpenseId: input.sharedExpenseId,
          expectedVersion: input.expectedVersion,
          addFriendGroupIds: input.addFriendGroupIds,
          removeParticipantIds: input.removeParticipantIds,
          reallocation: input.reallocation,
          accountId: ctx.auth.user.id,
        })
      } catch (error) {
        if (error instanceof ConversionError) {
          throw new TRPCError({
            code:
              error.code === 'PROVIDER_UNAVAILABLE'
                ? 'BAD_GATEWAY'
                : 'BAD_REQUEST',
            message: error.message,
          })
        }
        if (error instanceof SharedExpenseVersionConflictError) {
          throw new TRPCError({ code: 'CONFLICT', message: error.message })
        }
        throw error
      }
    })

export const confirmSharedExpenseParticipantsProcedure =
  scopedSessionOrMcpProcedure(SPLIIT_SCOPES.sharedExpensesManage)
    .input(z.object({ confirmationToken: z.string().min(20) }))
    .output(confirmSharedExpenseParticipantsOutputSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        return await confirmSharedExpenseParticipantChange({
          confirmationToken: input.confirmationToken,
          accountId: ctx.auth.user.id,
        })
      } catch (error) {
        if (error instanceof ConversionError) {
          throw new TRPCError({
            code:
              error.code === 'PROVIDER_UNAVAILABLE'
                ? 'BAD_GATEWAY'
                : 'BAD_REQUEST',
            message: error.message,
          })
        }
        if (error instanceof SharedExpenseVersionConflictError) {
          throw new TRPCError({ code: 'CONFLICT', message: error.message })
        }
        throw error
      }
    })

export const sharedExpenseParticipantsRouter = createTRPCRouter({
  get: getSharedExpenseParticipantsProcedure,
  prepare: prepareSharedExpenseParticipantsProcedure,
  confirm: confirmSharedExpenseParticipantsProcedure,
})
