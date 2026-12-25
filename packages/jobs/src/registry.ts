import { z } from 'zod'

/**
 * The only place where queue names and their payload contracts are declared.
 * Consumers can add a handler without losing type safety at enqueue sites.
 */
export const jobPayloadSchemas = {
  'recurring-expense.materialize': z.object({
    seriesId: z.string().min(1),
    sequence: z.number().int().positive(),
    occurrenceDate: z.string().date(),
  }),
  'recurring-expense.reconcile': z.object({
    /** Last series id processed by a bounded reconciliation page. */
    cursor: z.string().min(1).optional(),
  }),
  'notification.deliver': z.object({
    deliveryId: z.string().min(1),
  }),
  'notification.reconcile': z.object({
    /** Last delivery id examined by a bounded reconciliation page. */
    cursor: z.string().min(1).optional(),
  }),
  'notification.cleanup': z.object({}),
  'announcement.process': z.object({}),
  'webhook.deliver': z.object({ deliveryId: z.string().min(1) }),
  'webhook.reconcile': z.object({
    cursor: z.string().min(1).optional(),
  }),
  'webhook.cleanup': z.object({}),
  'anonymous-account.cleanup': z.object({}),
  'budget.evaluate': z.object({ groupId: z.string().min(1).optional() }),
  'bulk-categorize.run': z.object({
    runId: z.string().min(1),
    phase: z.enum(['calibration', 'full', 'rerun']),
    attemptId: z.string().min(1),
  }),
  'account-deletion.execute': z.object({
    accountId: z.string().min(1),
    generation: z.string().min(1).optional(),
  }),
  'group-deletion.sweep': z.object({}),
  'group-document.delete': z.object({ url: z.string().min(1) }),
  'shared-expense-draft.cleanup': z.object({}),
  'shared-expense-recurrence.materialize': z.object({
    seriesId: z.string().min(1),
    sequence: z.number().int().positive(),
    occurrenceDate: z.string().date(),
  }),
  'shared-expense-recurrence.reconcile': z.object({
    /** Last series id processed by a bounded reconciliation page. */
    cursor: z.string().min(1).optional(),
  }),
} as const

export type JobName = keyof typeof jobPayloadSchemas
export type JobPayloadMap = {
  [Name in JobName]: z.infer<(typeof jobPayloadSchemas)[Name]>
}
export type JobPayload<Name extends JobName> = JobPayloadMap[Name]

export const JOB_NAMES = {
  MATERIALIZE_RECURRING_EXPENSE: 'recurring-expense.materialize',
  RECONCILE_RECURRING_EXPENSES: 'recurring-expense.reconcile',
  NOTIFICATION_DELIVER: 'notification.deliver',
  NOTIFICATION_RECONCILE: 'notification.reconcile',
  NOTIFICATION_CLEANUP: 'notification.cleanup',
  ANNOUNCEMENT_PROCESS: 'announcement.process',
  WEBHOOK_DELIVER: 'webhook.deliver',
  WEBHOOK_RECONCILE: 'webhook.reconcile',
  WEBHOOK_CLEANUP: 'webhook.cleanup',
  ANONYMOUS_ACCOUNT_CLEANUP: 'anonymous-account.cleanup',
  EVALUATE_BUDGETS: 'budget.evaluate',
  BULK_CATEGORIZE: 'bulk-categorize.run',
  EXECUTE_ACCOUNT_DELETION: 'account-deletion.execute',
  GROUP_DELETION_SWEEP: 'group-deletion.sweep',
  GROUP_DOCUMENT_DELETE: 'group-document.delete',
  SHARED_EXPENSE_DRAFT_CLEANUP: 'shared-expense-draft.cleanup',
  MATERIALIZE_SHARED_EXPENSE_RECURRENCE:
    'shared-expense-recurrence.materialize',
  RECONCILE_SHARED_EXPENSE_RECURRENCES: 'shared-expense-recurrence.reconcile',
} as const satisfies Record<string, JobName>

export const RECURRING_MATERIALIZATION_QUEUE =
  JOB_NAMES.MATERIALIZE_RECURRING_EXPENSE
export const RECURRING_RECONCILIATION_QUEUE =
  JOB_NAMES.RECONCILE_RECURRING_EXPENSES
export const RECURRING_MATERIALIZATION_DLQ = `${RECURRING_MATERIALIZATION_QUEUE}.dead-letter`
export const RECURRING_RECONCILIATION_DLQ = `${RECURRING_RECONCILIATION_QUEUE}.dead-letter`

export const NOTIFICATION_DELIVER_QUEUE = JOB_NAMES.NOTIFICATION_DELIVER
export const NOTIFICATION_RECONCILE_QUEUE = JOB_NAMES.NOTIFICATION_RECONCILE
export const NOTIFICATION_CLEANUP_QUEUE = JOB_NAMES.NOTIFICATION_CLEANUP
export const NOTIFICATION_DELIVER_DLQ = `${NOTIFICATION_DELIVER_QUEUE}.dead-letter`
export const NOTIFICATION_RECONCILE_DLQ = `${NOTIFICATION_RECONCILE_QUEUE}.dead-letter`
export const NOTIFICATION_CLEANUP_DLQ = `${NOTIFICATION_CLEANUP_QUEUE}.dead-letter`
export const ANNOUNCEMENT_PROCESS_QUEUE = JOB_NAMES.ANNOUNCEMENT_PROCESS
export const ANNOUNCEMENT_PROCESS_DLQ = `${ANNOUNCEMENT_PROCESS_QUEUE}.dead-letter`
export const WEBHOOK_DELIVER_QUEUE = JOB_NAMES.WEBHOOK_DELIVER
export const WEBHOOK_RECONCILE_QUEUE = JOB_NAMES.WEBHOOK_RECONCILE
export const WEBHOOK_CLEANUP_QUEUE = JOB_NAMES.WEBHOOK_CLEANUP
export const WEBHOOK_DELIVER_DLQ = `${WEBHOOK_DELIVER_QUEUE}.dead-letter`
export const WEBHOOK_RECONCILE_DLQ = `${WEBHOOK_RECONCILE_QUEUE}.dead-letter`
export const WEBHOOK_CLEANUP_DLQ = `${WEBHOOK_CLEANUP_QUEUE}.dead-letter`
export const ANONYMOUS_ACCOUNT_CLEANUP_QUEUE =
  JOB_NAMES.ANONYMOUS_ACCOUNT_CLEANUP
export const ANONYMOUS_ACCOUNT_CLEANUP_DLQ = `${ANONYMOUS_ACCOUNT_CLEANUP_QUEUE}.dead-letter`
export const BUDGET_EVALUATE_QUEUE = JOB_NAMES.EVALUATE_BUDGETS
export const BUDGET_EVALUATE_DLQ = `${BUDGET_EVALUATE_QUEUE}.dead-letter`
export const BULK_CATEGORIZE_QUEUE = JOB_NAMES.BULK_CATEGORIZE
export const BULK_CATEGORIZE_DLQ = `${BULK_CATEGORIZE_QUEUE}.dead-letter`
export const ACCOUNT_DELETION_EXECUTE_QUEUE = JOB_NAMES.EXECUTE_ACCOUNT_DELETION
export const ACCOUNT_DELETION_EXECUTE_DLQ = `${ACCOUNT_DELETION_EXECUTE_QUEUE}.dead-letter`
export const GROUP_DELETION_SWEEP_QUEUE = JOB_NAMES.GROUP_DELETION_SWEEP
export const GROUP_DELETION_SWEEP_DLQ = `${GROUP_DELETION_SWEEP_QUEUE}.dead-letter`
export const GROUP_DOCUMENT_DELETE_QUEUE = JOB_NAMES.GROUP_DOCUMENT_DELETE
export const GROUP_DOCUMENT_DELETE_DLQ = `${GROUP_DOCUMENT_DELETE_QUEUE}.dead-letter`
export const SHARED_EXPENSE_DRAFT_CLEANUP_QUEUE =
  JOB_NAMES.SHARED_EXPENSE_DRAFT_CLEANUP
export const SHARED_EXPENSE_DRAFT_CLEANUP_DLQ = `${SHARED_EXPENSE_DRAFT_CLEANUP_QUEUE}.dead-letter`
export const SHARED_EXPENSE_RECURRENCE_MATERIALIZATION_QUEUE =
  JOB_NAMES.MATERIALIZE_SHARED_EXPENSE_RECURRENCE
export const SHARED_EXPENSE_RECURRENCE_RECONCILIATION_QUEUE =
  JOB_NAMES.RECONCILE_SHARED_EXPENSE_RECURRENCES
export const SHARED_EXPENSE_RECURRENCE_MATERIALIZATION_DLQ = `${SHARED_EXPENSE_RECURRENCE_MATERIALIZATION_QUEUE}.dead-letter`
export const SHARED_EXPENSE_RECURRENCE_RECONCILIATION_DLQ = `${SHARED_EXPENSE_RECURRENCE_RECONCILIATION_QUEUE}.dead-letter`

export const DEAD_LETTER_QUEUE_BY_SOURCE = {
  [RECURRING_MATERIALIZATION_QUEUE]: RECURRING_MATERIALIZATION_DLQ,
  [RECURRING_RECONCILIATION_QUEUE]: RECURRING_RECONCILIATION_DLQ,
  [NOTIFICATION_DELIVER_QUEUE]: NOTIFICATION_DELIVER_DLQ,
  [NOTIFICATION_RECONCILE_QUEUE]: NOTIFICATION_RECONCILE_DLQ,
  [NOTIFICATION_CLEANUP_QUEUE]: NOTIFICATION_CLEANUP_DLQ,
  [ANNOUNCEMENT_PROCESS_QUEUE]: ANNOUNCEMENT_PROCESS_DLQ,
  [WEBHOOK_DELIVER_QUEUE]: WEBHOOK_DELIVER_DLQ,
  [WEBHOOK_RECONCILE_QUEUE]: WEBHOOK_RECONCILE_DLQ,
  [WEBHOOK_CLEANUP_QUEUE]: WEBHOOK_CLEANUP_DLQ,
  [ANONYMOUS_ACCOUNT_CLEANUP_QUEUE]: ANONYMOUS_ACCOUNT_CLEANUP_DLQ,
  [BUDGET_EVALUATE_QUEUE]: BUDGET_EVALUATE_DLQ,
  [BULK_CATEGORIZE_QUEUE]: BULK_CATEGORIZE_DLQ,
  [ACCOUNT_DELETION_EXECUTE_QUEUE]: ACCOUNT_DELETION_EXECUTE_DLQ,
  [GROUP_DELETION_SWEEP_QUEUE]: GROUP_DELETION_SWEEP_DLQ,
  [GROUP_DOCUMENT_DELETE_QUEUE]: GROUP_DOCUMENT_DELETE_DLQ,
  [SHARED_EXPENSE_DRAFT_CLEANUP_QUEUE]: SHARED_EXPENSE_DRAFT_CLEANUP_DLQ,
  [SHARED_EXPENSE_RECURRENCE_MATERIALIZATION_QUEUE]:
    SHARED_EXPENSE_RECURRENCE_MATERIALIZATION_DLQ,
  [SHARED_EXPENSE_RECURRENCE_RECONCILIATION_QUEUE]:
    SHARED_EXPENSE_RECURRENCE_RECONCILIATION_DLQ,
} as const satisfies Record<JobName, string>

export function deadLetterQueueFor(sourceQueue: string): string | null {
  return (
    DEAD_LETTER_QUEUE_BY_SOURCE[
      sourceQueue as keyof typeof DEAD_LETTER_QUEUE_BY_SOURCE
    ] ?? null
  )
}

export function sourceQueueForDeadLetter(
  deadLetterQueue: string,
): JobName | null {
  const entry = Object.entries(DEAD_LETTER_QUEUE_BY_SOURCE).find(
    ([, queue]) => queue === deadLetterQueue,
  )
  return (entry?.[0] as JobName | undefined) ?? null
}

export const jobPayloadSchema = <Name extends JobName>(name: Name) =>
  jobPayloadSchemas[name]
