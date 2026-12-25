import { z } from 'zod'

import { budgetPeriodSchema } from '@spliit/domain'
import { NotificationSnapshotVersion } from '@spliit/domain/notification-delivery'
import { notificationCategorySchema } from '@spliit/domain/notifications'

const snapshotVersionSchema = z.literal(NotificationSnapshotVersion.V1)

const snapshotActorSchema = z.object({
  id: z.string(),
  name: z.string(),
  // Provenance for renderers ("You" vs "Someone" vs future system labels).
  // Optional so snapshots persisted before actor enrichment keep parsing.
  type: z.enum(['ACCOUNT', 'LEDGER_PARTICIPANT', 'SYSTEM']).optional(),
})

const snapshotRecipientSchema = z.object({
  accountId: z.string(),
  displayName: z.string(),
  // Optional so persisted V1 snapshots created before locale-aware delivery
  // continue to validate and render with sender fallbacks.
  locale: z.string().optional(),
  timeZone: z.string().optional(),
})

const snapshotPushFieldsSchema = z.object({
  subscriptionId: z.string(),
  title: z.string(),
  body: z.string(),
  url: z.string(),
  tag: z.string().optional(),
  icon: z.string().optional(),
})

const snapshotPaidBySchema = z.object({
  name: z.string(),
  amount: z.number().int(),
})

const snapshotExpenseSchema = z.object({
  id: z.string(),
  description: z.string(),
  amount: z.number().int(),
  currencyCode: z.string().nullable(),
  // Standard created-expense enrichment (category, settlement flag, payers).
  // All optional so pre-enrichment snapshots keep parsing; updated/deleted
  // snapshots never set these (updated stays changed-field names only).
  categoryName: z.string().nullable().optional(),
  isSettlement: z.boolean().optional(),
  // Top payers by paid amount, capped at 3; overflow goes in
  // `paidByOverflowCount`.
  paidBy: z.array(snapshotPaidBySchema).max(3).optional(),
  paidByOverflowCount: z.number().int().nonnegative().optional(),
})

const snapshotGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  // Per-recipient peer-aware label ("your friend ledger with X" for FRIEND
  // groups). Falls back to `name` when absent (pre-enrichment snapshots).
  displayName: z.string().optional(),
  // Active member count for the email group header. Absent when the group
  // row could not be loaded.
  memberCount: z.number().int().nonnegative().optional(),
})

const snapshotRecurrenceSchema = z.object({
  frequency: z.string(),
  interval: z.number().int().positive(),
  rule: z.string(),
})

const snapshotCommentSchema = z.object({
  id: z.string(),
  excerpt: z.string().max(200),
})

const snapshotImportSchema = z.object({
  count: z.number().int().nonnegative(),
  source: z.string().nullable(),
})

const snapshotPersonalShareSchema = z.object({
  paid: z.number().int().nonnegative(),
  owed: z.number().int().nonnegative(),
  currencyCode: z.string().nullable(),
  isSettlement: z.boolean(),
})

const expenseCreatedSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('expense_created'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  expense: snapshotExpenseSchema,
  group: snapshotGroupSchema,
  link: z.string(),
  date: z.string().optional(),
  personal: snapshotPersonalShareSchema.optional(),
})

const expenseUpdatedSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('expense_updated'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  expense: snapshotExpenseSchema,
  group: snapshotGroupSchema,
  link: z.string(),
  changedFields: z.array(z.string()),
  personal: snapshotPersonalShareSchema.optional(),
})

const expenseDeletedSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('expense_deleted'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  expense: snapshotExpenseSchema,
  group: snapshotGroupSchema,
  link: z.string(),
  stopped: z.boolean().optional(),
  date: z.string().optional(),
})

const expenseCommentSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('expense_comment'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  expense: z.object({
    id: z.string(),
    description: z.string(),
  }),
  group: snapshotGroupSchema,
  link: z.string(),
  comment: snapshotCommentSchema,
})

const recurringCreatedSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('recurring_created'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  expense: snapshotExpenseSchema,
  group: snapshotGroupSchema,
  link: z.string(),
  recurrence: snapshotRecurrenceSchema,
  date: z.string().optional(),
})

const recurringOccurrenceSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('recurring_occurrence'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  expense: snapshotExpenseSchema,
  group: snapshotGroupSchema,
  link: z.string(),
  recurrence: snapshotRecurrenceSchema,
})

const recurringSummarySnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('recurring_summary'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  group: snapshotGroupSchema,
  link: z.string(),
  title: z.string().nullable(),
  recurrence: snapshotRecurrenceSchema,
  operation: z.enum(['create', 'update', 'delete']),
  occurrenceCount: z.number().int().positive(),
  dateRange: z.object({ start: z.string(), end: z.string() }),
  stopped: z.boolean().optional(),
})

const recurringStoppedSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('recurring_stopped'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  group: snapshotGroupSchema,
  link: z.string(),
  recurrence: snapshotRecurrenceSchema,
  title: z.string().nullable().optional(),
})

const importSummarySnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('import_summary'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  group: snapshotGroupSchema,
  link: z.string(),
  import: snapshotImportSchema,
  totalAmount: z.number().int().nullable().optional(),
  currencyCode: z.string().nullable().optional(),
})

const categoryBulkSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('category_bulk'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  group: snapshotGroupSchema,
  link: z.string(),
  count: z.number().int().nonnegative(),
  distinctCategories: z.number().int().nonnegative().nullable().optional(),
})

const groupActivitySnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('group_activity'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  group: snapshotGroupSchema,
  link: z.string(),
  action: z.string(),
  summary: z.string().optional(),
})

const snapshotGroupDeletionBalanceParticipantSchema = z.object({
  name: z.string(),
  // Signed minor units in the ledger currency: positive means the participant
  // is owed money, negative means they owe the group.
  netBalance: z.number().int(),
  // True only on the recipient's own row, so renderers can say "You".
  isSelf: z.boolean().optional(),
})

const snapshotGroupDeletionBalancesSchema = z.object({
  currencyCode: z.string().nullable(),
  // Display symbol for custom ledgers without an ISO code.
  currency: z.string().nullable().optional(),
  participants: z.array(snapshotGroupDeletionBalanceParticipantSchema),
})

const snapshotGroupDeletionCurrencyBalancesSchema = z.object({
  currencyCode: z.string().nullable(),
  // Display symbol is only carried for the base-currency bucket.
  currency: z.string().nullable().optional(),
  participants: z.array(snapshotGroupDeletionBalanceParticipantSchema),
})

export const GROUP_DELETION_CATEGORY = 'GROUP_DELETION' as const

const groupDeletionSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('group_deletion'),
  // Transactional lifecycle notice: not a user-configurable preference
  // category (so it is deliberately not part of NotificationCategory).
  category: z.literal(GROUP_DELETION_CATEGORY),
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  group: snapshotGroupSchema,
  link: z.string(),
  event: z.enum(['scheduled', 'cancelled', 'deleted', 'archived']),
  /** True when this lifecycle milestone preserves the ledger via archival. */
  archive: z.boolean().optional(),
  scheduledDeletionAt: z.string().optional(),
  balances: snapshotGroupDeletionBalancesSchema.optional(),
  // Original-currency buckets when multiple currencies (or a non-base bucket)
  // carry non-zero balances that converted base totals can hide.
  currencyBalances: z
    .array(snapshotGroupDeletionCurrencyBalancesSchema)
    .optional(),
})

const settlementSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('settlement'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  expense: snapshotExpenseSchema,
  group: snapshotGroupSchema,
  link: z.string(),
})

const invitationSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('invitation'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  group: z.object({
    id: z.string(),
    name: z.string(),
  }),
  link: z.string(),
  inviterName: z.string(),
  inviterRole: z.enum(['ADMIN', 'MEMBER']),
})

const friendAddedSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('friend_added'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  group: z.object({
    id: z.string(),
    name: z.string(),
  }),
  link: z.string(),
  friendName: z.string(),
})

const budgetAlertSnapshotSchema = z.object({
  version: snapshotVersionSchema,
  kind: z.literal('budget_alert'),
  category: notificationCategorySchema,
  occurredAt: z.string(),
  actor: snapshotActorSchema.nullable(),
  recipient: snapshotRecipientSchema,
  unsubscribeCategory: notificationCategorySchema.optional(),
  push: snapshotPushFieldsSchema.optional(),
  budget: z.object({
    id: z.string(),
    name: z.string(),
    used: z.number().int(),
    limit: z.number().int(),
    currencyCode: z.string().nullable(),
    alertType: z.enum(['TRENDING_OVER', 'OVER']),
    periodStart: z.string(),
    periodEnd: z.string(),
    period: budgetPeriodSchema.optional(),
  }),
  group: snapshotGroupSchema,
  link: z.string(),
})

export const deliverySnapshotV1Schema = z.discriminatedUnion('kind', [
  expenseCreatedSnapshotSchema,
  expenseUpdatedSnapshotSchema,
  expenseDeletedSnapshotSchema,
  expenseCommentSnapshotSchema,
  recurringCreatedSnapshotSchema,
  recurringOccurrenceSnapshotSchema,
  recurringSummarySnapshotSchema,
  recurringStoppedSnapshotSchema,
  importSummarySnapshotSchema,
  categoryBulkSnapshotSchema,
  groupActivitySnapshotSchema,
  groupDeletionSnapshotSchema,
  settlementSnapshotSchema,
  invitationSnapshotSchema,
  friendAddedSnapshotSchema,
  budgetAlertSnapshotSchema,
])

export type DeliverySnapshotV1 = z.infer<typeof deliverySnapshotV1Schema>

export const DELIVERY_SNAPSHOT_KINDS = [
  'expense_created',
  'expense_updated',
  'expense_deleted',
  'expense_comment',
  'recurring_created',
  'recurring_occurrence',
  'recurring_summary',
  'recurring_stopped',
  'import_summary',
  'category_bulk',
  'group_activity',
  'group_deletion',
  'settlement',
  'invitation',
  'friend_added',
  'budget_alert',
] as const

export type DeliverySnapshotKind = (typeof DELIVERY_SNAPSHOT_KINDS)[number]
