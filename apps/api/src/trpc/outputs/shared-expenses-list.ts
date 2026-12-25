import { z } from 'zod'

import { categoryIdSchema } from '@spliit/domain'

const sharedExpenseListParticipantDisplaySchema = z.object({
  id: z.string(),
  name: z.string(),
  account: z
    .object({
      id: z.string(),
      name: z.string(),
      image: z.string().nullable(),
    })
    .nullable(),
  removed: z.boolean(),
  pending: z.boolean(),
  pendingFriendGroupId: z.string().nullable(),
})

const sharedExpenseListShareSchema = z.object({
  ledgerParticipant: sharedExpenseListParticipantDisplaySchema,
  shares: z.number().int(),
})

export const sharedExpenseListParticipantSchema = z.object({
  id: z.string(),
  accountId: z.string().nullable(),
  name: z.string(),
  image: z.string().nullable(),
  removed: z.boolean(),
  pending: z.boolean(),
  pendingFriendGroupId: z.string().nullable(),
})

export const listSharedExpensesOutputSchema = z.object({
  sharedExpenses: z.array(
    z.object({
      id: z.string(),
      expenseId: z.string(),
      title: z.string(),
      amount: z.number().int(),
      expenseDate: z.date(),
      expenseTimeZone: z.string(),
      createdAt: z.date(),
      categoryId: categoryIdSchema,
      currency: z.string(),
      currencyCode: z.string().nullable(),
      originalAmount: z.number().int().nullable(),
      originalCurrency: z.string().nullable(),
      conversionRate: z.number().nullable(),
      conversionSource: z.string().nullable(),
      paidByList: z.array(sharedExpenseListShareSchema),
      paidFor: z.array(sharedExpenseListShareSchema),
      participants: z.array(sharedExpenseListParticipantSchema),
      yourShare: z.number().int().optional(),
    }),
  ),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
})

export type ListSharedExpensesOutput = z.infer<
  typeof listSharedExpensesOutputSchema
>
