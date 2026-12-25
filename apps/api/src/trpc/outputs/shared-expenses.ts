import { z } from 'zod'

import { categoryIdSchema } from '@spliit/domain'

import { activityListItemSchema } from './activities'
import { expenseGetResponseSchema } from './expenses'

export const sharedExpenseParticipantSchema = z.object({
  id: z.string(),
  accountId: z.string().nullable(),
  name: z.string(),
  image: z.string().nullable(),
  removed: z.boolean(),
  pending: z.boolean(),
  pendingFriendGroupId: z.string().nullable().optional(),
})

export const sharedExpenseDraftParticipantSchema = z.object({
  id: z.string(),
  accountId: z.string().nullable(),
  name: z.string(),
  image: z.string().nullable(),
  pending: z.boolean(),
  pendingFriendGroupId: z.string().nullable().optional(),
})

export const sharedExpenseCurrencySchema = z.object({
  currency: z.string(),
  currencyCode: z.string().nullable(),
})

export const sharedExpenseFxProviderSourceSchema = z.object({
  provider: z.enum(['frankfurter', 'coinbase', 'fixed']),
  base: z.string(),
  target: z.string(),
  inverted: z.boolean().optional(),
})

export const sharedExpenseFxSnapshotSchema = z.object({
  from: sharedExpenseCurrencySchema,
  to: sharedExpenseCurrencySchema,
  rate: z.number(),
  source: z.enum(['EXCHANGE', 'CUSTOM']),
  lookupDate: z.string(),
  asOfDate: z.string(),
  providerSources: z.array(sharedExpenseFxProviderSourceSchema).optional(),
  via: z.array(z.string()).optional(),
})

export const listShareableFriendsOutputSchema = z.object({
  friends: z.array(
    z.object({
      friendGroupId: z.string(),
      accountId: z.string().nullable(),
      name: z.string(),
      image: z.string().nullable(),
      currency: z.string(),
      currencyCode: z.string().nullable(),
      pending: z.boolean(),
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
    fxSnapshots: z.array(sharedExpenseFxSnapshotSchema),
    participants: z.array(sharedExpenseParticipantSchema),
    expense: sharedExpenseExpenseSchema.nullable(),
    activities: z.array(activityListItemSchema),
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
  pending: z.boolean(),
  pendingFriendGroupId: z.string().nullable(),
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
