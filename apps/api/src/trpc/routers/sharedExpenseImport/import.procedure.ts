import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import { createRequestIdSchema } from '../../../lib/api/idempotency'
import {
  findSharedExpenseImportDuplicates,
  importSharedExpenses,
  SharedExpenseImportDuplicateError,
} from '../../../lib/api/shared-expense-import'
import { ConversionError } from '../../../lib/expense-conversion'
import { protectedProcedure } from '../../init'
import {
  sharedExpenseImportDuplicatesOutputSchema,
  sharedExpenseImportOutputSchema,
} from '../../outputs/shared-expense-import'

const MAX_ROWS = 10_000
const MAX_PARTICIPANTS = 500
const MAX_TOTAL_SPLIT_ENTRIES = 200_000
const MAX_TOTAL_APPROVED_KEYS = 50_000

const fingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/)

const shareModeSchema = z.enum([
  'EVENLY',
  'BY_SHARES',
  'BY_PERCENTAGE',
  'BY_AMOUNT',
])

const shareRowSchema = z.object({
  sourceParticipantId: z.string().trim().min(1).max(200),
  shares: z.number().int(),
})

export const sharedExpenseImportParticipantMappingSchema = z.discriminatedUnion(
  'mode',
  [
    z.object({
      sourceParticipantId: z.string().trim().min(1).max(200),
      sourceName: z.string().trim().min(1).max(200),
      mode: z.literal('SELF'),
    }),
    z.object({
      sourceParticipantId: z.string().trim().min(1).max(200),
      sourceName: z.string().trim().min(1).max(200),
      mode: z.literal('FRIEND'),
      friendGroupId: z.string().trim().min(1).max(200),
    }),
  ],
)

const sharedExpenseImportParticipantsSchema = z
  .array(sharedExpenseImportParticipantMappingSchema)
  .min(1)
  .max(MAX_PARTICIPANTS)
  .superRefine((participants, context) => {
    const seen = new Map<string, number>()
    for (const [index, participant] of participants.entries()) {
      const previous = seen.get(participant.sourceParticipantId)
      if (previous !== undefined) {
        context.addIssue({
          code: 'custom',
          message: `Source participant is duplicated (also used at mapping ${previous + 1})`,
          path: [index, 'sourceParticipantId'],
        })
      } else {
        seen.set(participant.sourceParticipantId, index)
      }
    }
  })

export const sharedExpenseImportRowSchema = z.object({
  rowId: z.string().trim().min(1).max(200),
  rowNumber: z.number().int().positive(),
  source: z.object({
    baseFingerprint: fingerprintSchema,
    originFingerprint: fingerprintSchema,
  }),
  title: z.string().trim().min(1).max(1_000),
  expenseDate: z.string().min(1).max(64),
  expenseTimeZone: z.string().trim().min(1).max(100).optional(),
  amount: z.number().int(),
  currency: z.string().trim().min(1).max(32),
  category: z.string().min(1).max(100),
  notes: z.string().max(20_000).nullable().optional(),
  splitMode: shareModeSchema,
  paidBySplitMode: shareModeSchema.optional(),
  paidBy: z.array(shareRowSchema).min(1).max(500),
  paidFor: z.array(shareRowSchema).min(1).max(500),
  approvedDuplicateKeys: z
    .array(z.string().min(1).max(200))
    .max(1_000)
    .optional(),
})

const sharedExpenseImportRowsSchema = z
  .array(sharedExpenseImportRowSchema)
  .min(1)
  .max(MAX_ROWS)
  .superRefine((rows, context) => {
    const seenRowIds = new Map<string, number>()
    const seenRowNumbers = new Map<number, number>()
    const seenOriginFingerprints = new Map<string, number>()
    let totalSplitEntries = 0
    let totalApprovedKeys = 0
    for (const [index, row] of rows.entries()) {
      const previousRowId = seenRowIds.get(row.rowId)
      if (previousRowId !== undefined) {
        context.addIssue({
          code: 'custom',
          message: `Row ID is duplicated (also used at row ${previousRowId + 1})`,
          path: [index, 'rowId'],
        })
      } else {
        seenRowIds.set(row.rowId, index)
      }
      const previousRowNumber = seenRowNumbers.get(row.rowNumber)
      if (previousRowNumber !== undefined) {
        context.addIssue({
          code: 'custom',
          message: `Source row number is duplicated (also used at payload row ${previousRowNumber + 1})`,
          path: [index, 'rowNumber'],
        })
      } else {
        seenRowNumbers.set(row.rowNumber, index)
      }
      const previousOrigin = seenOriginFingerprints.get(
        row.source.originFingerprint,
      )
      if (previousOrigin !== undefined) {
        context.addIssue({
          code: 'custom',
          message: `Origin fingerprint is duplicated (also used at payload row ${previousOrigin + 1})`,
          path: [index, 'source', 'originFingerprint'],
        })
      } else {
        seenOriginFingerprints.set(row.source.originFingerprint, index)
      }
      totalSplitEntries += row.paidBy.length + row.paidFor.length
      totalApprovedKeys += row.approvedDuplicateKeys?.length ?? 0
    }
    if (totalSplitEntries > MAX_TOTAL_SPLIT_ENTRIES) {
      context.addIssue({
        code: 'custom',
        message: `Total split entries across rows exceeds the limit of ${MAX_TOTAL_SPLIT_ENTRIES}`,
      })
    }
    if (totalApprovedKeys > MAX_TOTAL_APPROVED_KEYS) {
      context.addIssue({
        code: 'custom',
        message: `Total approved duplicate keys across rows exceeds the limit of ${MAX_TOTAL_APPROVED_KEYS}`,
      })
    }
  })

export const previewSharedExpenseImportDuplicatesInputSchema = z.object({
  participants: sharedExpenseImportParticipantsSchema,
  rows: sharedExpenseImportRowsSchema,
})

export const importSharedExpenseFileInputSchema = z.object({
  requestId: createRequestIdSchema,
  participants: sharedExpenseImportParticipantsSchema,
  rows: sharedExpenseImportRowsSchema,
})

function mapImportError(error: unknown): never {
  if (error instanceof SharedExpenseImportDuplicateError) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: error.message,
      cause: {
        code: 'SHARED_EXPENSE_IMPORT_DUPLICATE_CONFLICT',
        params: {
          rows: error.conflicts
            .map((conflict) => conflict.rowNumber)
            .join(', '),
        },
        conflicts: error.conflicts,
      },
    })
  }
  if (error instanceof ConversionError) {
    throw new TRPCError({
      code:
        error.code === 'PROVIDER_UNAVAILABLE' ? 'BAD_GATEWAY' : 'BAD_REQUEST',
      message: error.message,
    })
  }
  throw error
}

export const previewSharedExpenseImportDuplicatesProcedure = protectedProcedure
  .input(previewSharedExpenseImportDuplicatesInputSchema)
  .output(sharedExpenseImportDuplicatesOutputSchema)
  .mutation(async ({ ctx, input }) => {
    try {
      return await findSharedExpenseImportDuplicates({
        accountId: ctx.auth.user.id,
        participants: input.participants,
        rows: input.rows,
      })
    } catch (error) {
      return mapImportError(error)
    }
  })

export const importSharedExpenseFileProcedure = protectedProcedure
  .input(importSharedExpenseFileInputSchema)
  .output(sharedExpenseImportOutputSchema)
  .mutation(async ({ ctx, input }) => {
    try {
      return await importSharedExpenses({
        requestId: input.requestId,
        accountId: ctx.auth.user.id,
        participants: input.participants,
        rows: input.rows,
      })
    } catch (error) {
      return mapImportError(error)
    }
  })
