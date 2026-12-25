import { TRPCError } from '@trpc/server'

import { prisma, type Activity, type Prisma } from '@spliit/db'
import { dateOnlyInTimeZone, toSecondPrecision } from '@spliit/domain'
import type {
  ActivityData,
  ExpenseChangedField,
} from '@spliit/domain/activities'
import type { SpliitBoss } from '@spliit/jobs'

import type { ActivityNotificationEvent } from '../../notifications/types'
import {
  buildExpenseActivityData,
  createActivityRow,
  getActivitiesForLedger,
  planSharedExpenseActivityNotification,
  type ActivityListItem,
} from '../activities'
import { requireActiveSharedExpenseAccess } from './access'

export type SharedExpenseActivityType =
  | 'EXPENSE_CREATED'
  | 'EXPENSE_UPDATED'
  | 'EXPENSE_DELETED'
  | 'EXPENSE_COMMENTED'

export const SHARED_EXPENSE_ACTIVITY_FEED_LIMIT = 50

/**
 * Reusable shared-expense event writer.
 *
 * Shared expenses own a group-less ledger, so they cannot use group-scoped
 * `planNotificationForActivity`. This writer persists the ledger Activity row
 * and fans out preference-respecting notifications to the active shared-expense
 * participants (actor excluded, pending/removed accounts excluded) through the
 * regular delivery planner.
 *
 * Mutation callers pass their own transaction so the activity row, delivery
 * rows, and any enqueued jobs commit/roll back atomically with the expense
 * write. For deletes, call before deleting the ledger: the activity row is
 * cascaded away with the ledger, while the already-persisted delivery rows keep
 * their snapshot and their `activityId` is set null by the FK.
 */
export async function recordSharedExpenseActivity(args: {
  tx: Prisma.TransactionClient
  sharedExpenseId: string
  /** Optional preloaded ledger id; derived from the shared expense if omitted. */
  ledgerId?: string
  type: SharedExpenseActivityType
  actorAccountId: string
  expenseId: string
  data: ActivityData
  expenseCommentId?: string
  activityId?: string
  boss?: SpliitBoss | null
}): Promise<{
  activity: Activity
  event: ActivityNotificationEvent
  deliveryIds: string[]
}> {
  const sharedExpense = await args.tx.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: { ledgerId: true },
  })
  if (!sharedExpense) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense not found',
    })
  }
  if (args.ledgerId && args.ledgerId !== sharedExpense.ledgerId) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Shared expense ledger mismatch',
    })
  }
  const ledgerId = args.ledgerId ?? sharedExpense.ledgerId

  const activity = await createActivityRow(
    ledgerId,
    {
      id: args.activityId,
      type: args.type,
      actor: { type: 'ACCOUNT', id: args.actorAccountId },
      subject: { type: 'EXPENSE', id: args.expenseId },
      data: args.data,
      expenseCommentId: args.expenseCommentId,
    },
    args.tx,
  )
  const { event, deliveryIds } = await planSharedExpenseActivityNotification({
    tx: args.tx,
    sharedExpenseId: args.sharedExpenseId,
    activity,
    data: args.data,
    type: args.type,
    actor: { type: 'ACCOUNT', id: args.actorAccountId },
    subject: { type: 'EXPENSE', id: args.expenseId },
    boss: args.boss,
  })
  return { activity, event, deliveryIds }
}

export type SharedExpenseDeletionActivityExpense = {
  id: string
  title: string
  amount: number
  expenseDate: Date | string
  expenseTimeZone: string
  originalAmount: number | null
  originalCurrency: string | null
  conversionRate: number | { toString(): string } | null
  conversionSource: string | null
}

/**
 * Helper for the shared-expense delete mutation. Must be called inside the
 * delete transaction before the expense/ledger rows are removed: the activity
 * row is cascaded with the ledger while the planned delivery rows keep their
 * snapshots (their activityId is set null).
 */
export async function recordSharedExpenseDeletionActivity(args: {
  tx: Prisma.TransactionClient
  sharedExpenseId: string
  ledgerId: string
  ledgerCurrencyCode: string | null
  actorAccountId: string
  expense: SharedExpenseDeletionActivityExpense
  affectedParticipants: string[]
  boss?: SpliitBoss | null
}) {
  const expenseDate = toSecondPrecision(new Date(args.expense.expenseDate))
  const dateStr = dateOnlyInTimeZone(expenseDate, args.expense.expenseTimeZone)
    .toISOString()
    .slice(0, 10)
  return recordSharedExpenseActivity({
    tx: args.tx,
    sharedExpenseId: args.sharedExpenseId,
    ledgerId: args.ledgerId,
    type: 'EXPENSE_DELETED',
    actorAccountId: args.actorAccountId,
    expenseId: args.expense.id,
    data: buildExpenseActivityData({
      summary: args.expense.title,
      title: args.expense.title,
      amount: args.expense.amount,
      currencyCode: args.expense.originalCurrency ?? null,
      date: dateStr,
      affectedParticipants: args.affectedParticipants,
      originalAmount: args.expense.originalAmount ?? undefined,
      conversionRate:
        args.expense.conversionRate != null
          ? Number(args.expense.conversionRate)
          : undefined,
      conversionSource:
        (args.expense.conversionSource as
          | 'EXCHANGE'
          | 'CUSTOM'
          | 'EXACT'
          | null) ?? undefined,
      ledgerCurrencyCode: args.ledgerCurrencyCode,
    }),
    boss: args.boss,
  })
}

export type SharedExpenseParticipantUpdateActivityExpense = {
  id: string
  title: string
  amount: number
  expenseDate: Date | string
  expenseTimeZone: string
  originalAmount: number | null
  originalCurrency: string | null
  conversionRate: number | { toString(): string } | null
  conversionSource: string | null
}

/**
 * Record an `EXPENSE_UPDATED` activity for a participant-set change on a
 * published shared expense. Call after participant rows are removed/revived so
 * notification planning resolves only the post-change active participants
 * (removed participants receive no notification).
 */
export async function recordSharedExpenseParticipantUpdateActivity(args: {
  tx: Prisma.TransactionClient
  sharedExpenseId: string
  ledgerId: string
  ledgerCurrencyCode: string | null
  actorAccountId: string
  expense: SharedExpenseParticipantUpdateActivityExpense
  addedNames: string[]
  removedNames: string[]
  changedFields: ExpenseChangedField[]
  affectedParticipants: string[]
  boss?: SpliitBoss | null
}) {
  const expenseDate = toSecondPrecision(new Date(args.expense.expenseDate))
  const dateStr = dateOnlyInTimeZone(expenseDate, args.expense.expenseTimeZone)
    .toISOString()
    .slice(0, 10)
  const participantParts: string[] = []
  if (args.addedNames.length > 0) {
    participantParts.push(`added ${args.addedNames.join(', ')}`)
  }
  if (args.removedNames.length > 0) {
    participantParts.push(`removed ${args.removedNames.join(', ')}`)
  }
  const summary =
    participantParts.length > 0
      ? `Participants updated for "${args.expense.title}": ${participantParts.join('; ')}.`
      : `Participants updated for "${args.expense.title}".`
  return recordSharedExpenseActivity({
    tx: args.tx,
    sharedExpenseId: args.sharedExpenseId,
    ledgerId: args.ledgerId,
    type: 'EXPENSE_UPDATED',
    actorAccountId: args.actorAccountId,
    expenseId: args.expense.id,
    data: buildExpenseActivityData({
      summary,
      title: args.expense.title,
      amount: args.expense.amount,
      currencyCode: args.expense.originalCurrency ?? null,
      date: dateStr,
      changedFields: args.changedFields,
      affectedParticipants: args.affectedParticipants,
      originalAmount: args.expense.originalAmount ?? undefined,
      conversionRate:
        args.expense.conversionRate != null
          ? Number(args.expense.conversionRate)
          : undefined,
      conversionSource:
        (args.expense.conversionSource as
          | 'EXCHANGE'
          | 'CUSTOM'
          | 'EXACT'
          | null) ?? undefined,
      ledgerCurrencyCode: args.ledgerCurrencyCode,
    }),
    boss: args.boss,
  })
}

/**
 * Participant-scoped activity feed for one shared expense. Access is checked
 * before reading so removed participants and non-participants get the same
 * NOT_FOUND as a missing shared expense.
 */
export async function getSharedExpenseActivities(args: {
  sharedExpenseId: string
  accountId: string
  offset?: number
  limit?: number
  client?: Prisma.TransactionClient | typeof prisma
}): Promise<ActivityListItem[]> {
  const client = args.client ?? prisma
  const access = await requireActiveSharedExpenseAccess({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
    client,
  })
  return getActivitiesForLedger(
    access.sharedExpense.ledgerId,
    { offset: args.offset, length: args.limit },
    client,
  )
}
