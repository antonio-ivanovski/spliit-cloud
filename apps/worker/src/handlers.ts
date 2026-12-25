import { processAnnouncementCampaigns } from '@spliit/api/lib/announcements/process'
import { processCategorizationJob } from '@spliit/api/lib/api/bulk-categorization-run'
import { processDueGroupDeletions } from '@spliit/api/lib/api/group-deletion'
import {
  materializeRecurringExpense,
  reconcileDueRecurringExpenses,
} from '@spliit/api/lib/api/recurrence-series'
import { runSharedExpenseDraftCleanup } from '@spliit/api/lib/api/shared-expenses/draft-cleanup'
import {
  materializeSharedExpenseRecurrence,
  reconcileDueSharedExpenseRecurrences,
} from '@spliit/api/lib/api/shared-expenses/recurrence'
import { executeAccountDeletion } from '@spliit/api/lib/auth/account-deletion'
import { runAnonymousAccountCleanup } from '@spliit/api/lib/auth/anonymous-account-cleanup'
import { evaluateBudgets } from '@spliit/api/lib/budgets/evaluate'
import { runNotificationCleanup } from '@spliit/api/lib/notifications/delivery-cleanup'
import { reconcileMissingDeliveryJobs } from '@spliit/api/lib/notifications/delivery-reconciliation'
import { handleWebhookDelivery } from '@spliit/api/lib/webhooks/delivery'
import {
  cleanupWebhookDeliveries,
  reconcileWebhookDeliveries,
} from '@spliit/api/lib/webhooks/maintenance'
import { deleteS3ObjectStrict } from '@spliit/api/routes/upload'
import { JOB_NAMES, sendJob, type JobHandlers } from '@spliit/jobs'

import { handleNotificationDelivery } from './notification-delivery'

export const handlers: JobHandlers = {
  [JOB_NAMES.ANNOUNCEMENT_PROCESS]: async () => {
    await processAnnouncementCampaigns()
  },
  [JOB_NAMES.BULK_CATEGORIZE]: async (payload) => {
    await processCategorizationJob(
      payload.runId,
      payload.phase,
      payload.attemptId,
    )
  },
  [JOB_NAMES.MATERIALIZE_RECURRING_EXPENSE]: async (payload, context) => {
    await materializeRecurringExpense(payload, context.boss)
  },
  [JOB_NAMES.RECONCILE_RECURRING_EXPENSES]: async (payload, context) => {
    await reconcileDueRecurringExpenses(context.boss, payload)
  },
  [JOB_NAMES.NOTIFICATION_DELIVER]: async (payload, context) => {
    await handleNotificationDelivery(payload.deliveryId, context)
  },
  [JOB_NAMES.NOTIFICATION_RECONCILE]: async (payload, context) => {
    const result = await reconcileMissingDeliveryJobs(context.boss, {
      cursor: payload.cursor ?? null,
    })
    console.log(
      JSON.stringify({
        component: 'notification-reconciliation',
        reconciled: result.reconciled,
        scanned: result.scanned,
      }),
    )
    if (result.nextCursor) {
      await sendJob(context.boss, JOB_NAMES.NOTIFICATION_RECONCILE, {
        cursor: result.nextCursor,
      })
    }
  },
  [JOB_NAMES.NOTIFICATION_CLEANUP]: async (_payload, _context) => {
    const result = await runNotificationCleanup()
    console.log(
      JSON.stringify({
        component: 'notification-cleanup',
        sentDeleted: result.sentDeleted,
        failedDeleted: result.failedDeleted,
      }),
    )
  },
  [JOB_NAMES.WEBHOOK_DELIVER]: async (payload, context) => {
    await handleWebhookDelivery(payload.deliveryId, context)
  },
  [JOB_NAMES.WEBHOOK_RECONCILE]: async (payload, context) => {
    const result = await reconcileWebhookDeliveries(
      context.boss,
      payload.cursor ?? null,
    )
    if (result.nextCursor) {
      await sendJob(context.boss, JOB_NAMES.WEBHOOK_RECONCILE, {
        cursor: result.nextCursor,
      })
    }
  },
  [JOB_NAMES.WEBHOOK_CLEANUP]: async () => {
    await cleanupWebhookDeliveries()
  },
  [JOB_NAMES.ANONYMOUS_ACCOUNT_CLEANUP]: async (_payload, _context) => {
    const result = await runAnonymousAccountCleanup()
    console.log(
      JSON.stringify({
        component: 'anonymous-account-cleanup',
        deleted: result.deleted,
      }),
    )
  },
  [JOB_NAMES.GROUP_DELETION_SWEEP]: async (_payload, context) => {
    const result = await processDueGroupDeletions({ boss: context.boss })
    console.log(
      JSON.stringify({
        component: 'group-deletion-sweep',
        due: result.due,
        finalized: result.finalized,
        skipped: result.skipped,
        failed: result.failed,
      }),
    )
  },
  [JOB_NAMES.GROUP_DOCUMENT_DELETE]: async (payload) => {
    await deleteS3ObjectStrict(payload.url)
  },
  [JOB_NAMES.SHARED_EXPENSE_DRAFT_CLEANUP]: async () => {
    const result = await runSharedExpenseDraftCleanup()
    console.log(
      JSON.stringify({
        component: 'shared-expense-draft-cleanup',
        due: result.due,
        expired: result.expired,
        skipped: result.skipped,
        failed: result.failed,
      }),
    )
  },
  [JOB_NAMES.MATERIALIZE_SHARED_EXPENSE_RECURRENCE]: async (
    payload,
    context,
  ) => {
    await materializeSharedExpenseRecurrence(payload, context.boss)
  },
  [JOB_NAMES.RECONCILE_SHARED_EXPENSE_RECURRENCES]: async (
    payload,
    context,
  ) => {
    await reconcileDueSharedExpenseRecurrences(context.boss, payload)
  },
  [JOB_NAMES.EVALUATE_BUDGETS]: async (payload, context) => {
    const results = await evaluateBudgets(payload.groupId, context.boss)
    console.log(
      JSON.stringify({
        component: 'budget-evaluation',
        evaluated: results.length,
      }),
    )
  },
  [JOB_NAMES.EXECUTE_ACCOUNT_DELETION]: async (payload, context) => {
    const result = await executeAccountDeletion(
      payload.accountId,
      context.boss,
      new Date(),
      payload.generation,
    )
    console.log(
      JSON.stringify({
        component: 'account-deletion-execution',
        accountId: payload.accountId,
        ...result,
      }),
    )
  },
}
