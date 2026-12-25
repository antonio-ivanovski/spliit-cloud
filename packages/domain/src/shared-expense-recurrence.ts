import { z } from 'zod'

import { categoryIdSchema } from './categories'

/** Stable participant reference used inside a recurring shared-expense template. */
export const SHARED_EXPENSE_SELF_PARTICIPANT_KEY = 'self'

export function sharedExpenseFriendParticipantKey(
  friendGroupId: string,
): string {
  return `friend:${friendGroupId}`
}

const splitModeSchema = z.enum([
  'EVENLY',
  'BY_SHARES',
  'BY_PERCENTAGE',
  'BY_AMOUNT',
  'ITEMIZED',
])

const itemSplitModeSchema = z.enum([
  'EVENLY',
  'BY_SHARES',
  'BY_PERCENTAGE',
  'BY_AMOUNT',
])

const templateShareSchema = z.object({
  participant: z.string().min(1),
  shares: z.number().int(),
})

const templateItemSchema = z.object({
  title: z.string().min(1),
  unitPrice: z
    .number()
    .int()
    .refine((value) => value !== 0),
  /** Stored milli-units, matching ExpenseItem.quantity. */
  quantity: z.number().int().min(1),
  amount: z
    .number()
    .int()
    .refine((value) => value !== 0),
  splitMode: itemSplitModeSchema,
  paidFor: z.array(templateShareSchema).min(1),
})

const templateRemainderSchema = z.object({
  splitMode: itemSplitModeSchema,
  allocationMode: z.enum(['CUSTOM', 'PROPORTIONAL']).default('CUSTOM'),
  paidFor: z.array(templateShareSchema),
})

/**
 * JSON-safe template stored on a shared-expense recurrence series. Split rows
 * reference stable participant keys (`self` or `friend:<friendGroupId>`) rather
 * than ledger participant ids, because every occurrence owns a fresh ledger and
 * fresh participant rows. Receipts/documents are deliberately absent so an
 * occurrence never copies the source receipt.
 */
export const sharedExpenseRecurrenceTemplateSchema = z.object({
  currency: z.object({
    currency: z.string().min(1),
    currencyCode: z.string().nullable(),
  }),
  /** Selected friend ledgers in draft creation order, excluding the creator. */
  friendGroupIds: z.array(z.string().min(1)).min(1),
  title: z.string().min(2),
  categoryId: categoryIdSchema,
  /**
   * Entered expense-currency minor units, resolved into the ledger per
   * occurrence.
   */
  amount: z.number().int().positive(),
  conversionSource: z.enum(['EXCHANGE', 'CUSTOM', 'EXACT']).nullable(),
  originalCurrency: z.string().nullable(),
  conversionRate: z.number().positive().nullable(),
  exactAmount: z.number().int().positive().nullable(),
  isMultiPayer: z.boolean(),
  paidBySplitMode: splitModeSchema,
  paidByList: z.array(templateShareSchema).min(1),
  paidFor: z.array(templateShareSchema).min(1),
  splitMode: splitModeSchema,
  notes: z.string().nullable(),
  items: z.array(templateItemSchema).max(100),
  itemizedRemainder: templateRemainderSchema.nullable(),
})

export type SharedExpenseRecurrenceTemplate = z.infer<
  typeof sharedExpenseRecurrenceTemplateSchema
>
