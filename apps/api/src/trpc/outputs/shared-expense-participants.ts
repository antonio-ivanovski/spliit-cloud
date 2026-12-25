import { z } from 'zod'

const participantBalanceSchema = z.object({
  paidMinor: z.number().int(),
  owedMinor: z.number().int(),
  netMinor: z.number().int(),
})

const participantManagerParticipantSchema = z.object({
  id: z.string(),
  accountId: z.string().nullable(),
  name: z.string(),
  image: z.string().nullable(),
  pending: z.boolean(),
  friendGroupId: z.string().nullable(),
  requiresPaidByReallocation: z.boolean(),
  requiresPaidForReallocation: z.boolean(),
  balance: participantBalanceSchema,
})

const participantManagerFriendSchema = z.object({
  friendGroupId: z.string(),
  accountId: z.string().nullable(),
  name: z.string(),
  image: z.string().nullable(),
  currency: z.string(),
  currencyCode: z.string().nullable(),
  pending: z.boolean(),
  alreadyParticipant: z.boolean(),
})

export const sharedExpenseParticipantManagerStateOutputSchema = z.object({
  sharedExpenseId: z.string(),
  isDraft: z.boolean(),
  version: z.number().int().positive().nullable(),
  currency: z.string(),
  currencyCode: z.string().nullable(),
  participants: z.array(participantManagerParticipantSchema),
  availableFriends: z.array(participantManagerFriendSchema),
})

const participantPreviewEntrySchema = z.object({
  id: z.string(),
  accountId: z.string().nullable(),
  name: z.string(),
  image: z.string().nullable(),
  pending: z.boolean(),
  friendGroupId: z.string().nullable(),
  requiresPaidByReallocation: z.boolean(),
  requiresPaidForReallocation: z.boolean(),
  change: z.enum(['keep', 'add', 'restore', 'remove']),
  before: participantBalanceSchema.nullable(),
  after: participantBalanceSchema.nullable(),
})

const shareRowSchema = z.object({
  participantId: z.string(),
  shares: z.number().int(),
})

const splitModeSchema = z.enum([
  'EVENLY',
  'BY_SHARES',
  'BY_PERCENTAGE',
  'BY_AMOUNT',
  'ITEMIZED',
])

export const participantBlockerCodeSchema = z.enum([
  'cannotRemoveCreator',
  'cannotRemoveLastParticipant',
  'duplicateReallocationInstruction',
  'duplicateReallocationTarget',
  'emptyReallocationTargets',
  'invalidReallocationTarget',
  'invalidShares',
  'paidByReallocationRequired',
  'paidForReallocationRequired',
  'unknownReallocationParticipant',
  'unknownRemovedParticipant',
])

const participantBlockerSchema = z.object({
  code: participantBlockerCodeSchema,
  message: z.string(),
  participantId: z.string().nullable(),
  side: z.enum(['participants', 'paidBy', 'paidFor']).nullable(),
})

const obligationSchema = z.object({
  from: z.string(),
  to: z.string(),
  amountMinor: z.number().int(),
})

export const sharedExpenseParticipantPreviewSchema = z.object({
  sharedExpenseId: z.string(),
  isDraft: z.boolean(),
  expectedVersion: z.number().int().positive().nullable(),
  currency: z.string(),
  currencyCode: z.string().nullable(),
  participants: z.array(participantPreviewEntrySchema),
  removedParticipantIds: z.array(z.string()),
  added: z.array(
    z.object({
      friendGroupId: z.string(),
      participantId: z.string(),
      name: z.string(),
      pending: z.boolean(),
    }),
  ),
  allocations: z
    .object({
      paidBy: z.array(shareRowSchema),
      paidFor: z.array(shareRowSchema),
      items: z.array(
        z.object({
          itemId: z.string(),
          paidFor: z.array(shareRowSchema),
        }),
      ),
      itemizedRemainder: z
        .object({
          splitMode: splitModeSchema,
          allocationMode: z.enum(['CUSTOM', 'PROPORTIONAL']),
          paidFor: z.array(shareRowSchema),
        })
        .nullable(),
    })
    .nullable(),
  obligations: z.object({
    before: z.array(obligationSchema),
    after: z.array(obligationSchema).nullable(),
  }),
  blockers: z.array(participantBlockerSchema),
  canSave: z.boolean(),
  summary: z.string(),
})

export const prepareSharedExpenseParticipantsOutputSchema = z.object({
  preview: sharedExpenseParticipantPreviewSchema,
  confirmationToken: z.string().nullable(),
})

export const confirmSharedExpenseParticipantsOutputSchema = z.object({
  sharedExpenseId: z.string(),
  expenseId: z.string().nullable(),
  version: z.number().int().positive().nullable(),
})
