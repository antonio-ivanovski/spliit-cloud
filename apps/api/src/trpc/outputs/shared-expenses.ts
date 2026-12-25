import { z } from 'zod'

import { categoryIdSchema } from '@spliit/domain'

import { expenseGetResponseSchema } from './expenses'

export const sharedExpenseParticipantSchema = z.object({
  id: z.string(),
  accountId: z.string().nullable(),
  name: z.string(),
  image: z.string().nullable(),
  removed: z.boolean(),
})

export const sharedExpenseDraftParticipantSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  name: z.string(),
  image: z.string().nullable(),
})

export const listShareableFriendsOutputSchema = z.object({
  groups: z.array(
    z.object({
      currency: z.string(),
      currencyCode: z.string().nullable(),
      friends: z.array(
        z.object({
          accountId: z.string(),
          name: z.string(),
          image: z.string().nullable(),
          friendGroupId: z.string(),
        }),
      ),
    }),
  ),
})

export const startSharedExpenseDraftOutputSchema = z.object({
  id: z.string(),
  ledgerId: z.string(),
  currency: z.string(),
  currencyCode: z.string().nullable(),
  participants: z.array(sharedExpenseDraftParticipantSchema),
})

export const sharedExpenseExpenseSchema = expenseGetResponseSchema.extend({
  createdByAccountId: z.string().nullable(),
})

export const getSharedExpenseOutputSchema = z.object({
  sharedExpense: z.object({
    id: z.string(),
    ledgerId: z.string(),
    expenseId: z.string().nullable(),
    currency: z.string(),
    currencyCode: z.string().nullable(),
    createdByAccountId: z.string().nullable(),
    isDraft: z.boolean(),
    canEdit: z.boolean(),
    canDelete: z.boolean(),
    participants: z.array(sharedExpenseParticipantSchema),
    expense: sharedExpenseExpenseSchema.nullable(),
  }),
})

export const createSharedExpenseOutputSchema = z.object({
  expenseId: z.string(),
  version: z.number().int().positive(),
})

export const updateSharedExpenseOutputSchema = z.object({
  expenseId: z.string(),
  version: z.number().int().positive(),
})

export const deleteSharedExpenseOutputSchema = z.object({})

const sharedListParticipantDisplaySchema = z.object({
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
})

const sharedListShareSchema = z.object({
  ledgerParticipant: sharedListParticipantDisplaySchema,
  shares: z.number().int(),
})

export const listSharedExpensesForFriendOutputSchema = z.object({
  sharedExpenses: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      amount: z.number().int(),
      expenseDate: z.date(),
      expenseTimeZone: z.string(),
      categoryId: categoryIdSchema,
      currency: z.string(),
      currencyCode: z.string().nullable(),
      paidByList: z.array(sharedListShareSchema),
      paidFor: z.array(sharedListShareSchema),
      participants: z.array(sharedExpenseParticipantSchema),
      yourShare: z.number().int().optional(),
    }),
  ),
})
