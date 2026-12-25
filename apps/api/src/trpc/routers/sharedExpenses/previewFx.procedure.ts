import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import { previewSharedExpenseFxForAccount } from '../../../lib/api/shared-expenses/preview-fx'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { ConversionError } from '../../../lib/expense-conversion'
import { scopedSessionOrMcpProcedure } from '../../init'

const currencySchema = z.object({
  currency: z.string(),
  currencyCode: z.string().nullable(),
})

const obligationSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  amount: z.number().int().positive(),
})

const manualRateDestinationSchema = z.object({
  currency: z.string().trim().min(1).max(16),
  currencyCode: z.string().trim().min(1).max(16).nullable().optional(),
})

const manualRateEntrySchema = z.union([
  z.object({
    currencyCode: z.string().min(1),
    currency: z.string().min(1).optional(),
    rate: z.number().finite().positive(),
  }),
  z.object({
    destination: manualRateDestinationSchema,
    rate: z.number().finite().positive(),
  }),
])

const manualRatesSchema = z.union([
  z.record(z.string().min(1), z.number().finite().positive()),
  z.array(manualRateEntrySchema).max(32),
])

export const previewSharedExpenseFxInputSchema = z.object({
  sharedExpenseId: z.string().min(1),
  expenseDate: z.coerce.date(),
  originalCurrencyCode: z.string().trim().min(1).max(16),
  obligations: z.array(obligationSchema).max(1000),
  manualRates: manualRatesSchema.optional(),
})

const fxSnapshotSchema = z.object({
  from: currencySchema,
  to: currencySchema,
  rate: z.number(),
  source: z.enum(['EXCHANGE', 'CUSTOM']),
  lookupDate: z.string(),
  asOfDate: z.string(),
  providerSources: z
    .array(
      z.object({
        provider: z.enum(['frankfurter', 'coinbase', 'fixed']),
        base: z.string(),
        target: z.string(),
        inverted: z.boolean().optional(),
      }),
    )
    .optional(),
  via: z.array(z.string()).optional(),
})

export const previewSharedExpenseFxOutputSchema = z.object({
  lookupDate: z.string(),
  originalCurrency: currencySchema,
  legs: z.array(
    z.object({
      from: z.string(),
      to: z.string(),
      amount: z.number().int(),
      convertedAmount: z.number().int(),
      destination: currencySchema.nullable(),
      snapshot: fxSnapshotSchema.nullable(),
    }),
  ),
  snapshots: z.array(fxSnapshotSchema),
})

/**
 * Authorized FX preview for a shared-expense form/detail. The caller must be an
 * active participant of the shared expense and every obligation endpoint must
 * reference an active participant of that same shared expense. Returns
 * converted legs and only the snapshots referenced by them; unrelated pair
 * ledgers are never resolved or exposed.
 */
export const previewSharedExpenseFxProcedure = scopedSessionOrMcpProcedure(
  SPLIIT_SCOPES.sharedExpensesRead,
)
  .input(previewSharedExpenseFxInputSchema)
  .output(previewSharedExpenseFxOutputSchema)
  .query(async ({ ctx, input }) => {
    try {
      return await previewSharedExpenseFxForAccount({
        sharedExpenseId: input.sharedExpenseId,
        accountId: ctx.auth.user.id,
        expenseDate: input.expenseDate,
        originalCurrencyCode: input.originalCurrencyCode,
        obligations: input.obligations,
        manualRates: input.manualRates,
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
      throw error
    }
  })
