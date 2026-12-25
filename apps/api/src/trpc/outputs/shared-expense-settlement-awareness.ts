import { z } from 'zod'

const obligationAmountsSchema = z.object({
  youOwe: z.number().int(),
  peerOwesYou: z.number().int(),
})

const projectionIssueSchema = z.enum([
  'MISSING_FX_SNAPSHOT',
  'PAIR_LEDGER_PROJECTION_UNAVAILABLE',
])

const friendLedgerSchema = z.object({
  groupId: z.string(),
  pending: z.boolean(),
  currency: z.string(),
  currencyCode: z.string().nullable(),
  net: z.number().int(),
  projectionComplete: z.boolean(),
  projectionIssue: projectionIssueSchema.nullable(),
  settled: z.boolean().nullable(),
})

export const sharedExpenseSettlementAwarenessPairSchema = z.object({
  participantId: z.string(),
  accountId: z.string().nullable(),
  name: z.string(),
  image: z.string().nullable(),
  pending: z.boolean(),
  obligations: obligationAmountsSchema,
  friendLedger: friendLedgerSchema.nullable(),
})

export const sharedExpenseSettlementAwarenessOutputSchema = z.object({
  sharedExpenseId: z.string(),
  currency: z.string(),
  currencyCode: z.string().nullable(),
  pairs: z.array(sharedExpenseSettlementAwarenessPairSchema),
})
