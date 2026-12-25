import { RecurringExpenseSeriesStatus, type Prisma } from '@spliit/db'
import { calculateRecurrenceDate } from '@spliit/domain'
import type { SpliitBoss } from '@spliit/jobs'

import { lockSharedExpense } from '../access'
import { advanceSharedExpenseRecurrenceSeries } from './advance'

export type SharedExpenseRecurrencePublicationGuardContext = {
  tx: Prisma.TransactionClient
  sharedExpenseId: string
  expenseId: string
  accountId: string
}

export type SharedExpenseRecurrencePublicationGuard = (
  context: SharedExpenseRecurrencePublicationGuardContext,
) => Promise<void>

export type SharedExpenseRecurrenceGuardExpectation = {
  seriesId: string
  sequence: number
  occurrenceDate: Date
  occurrenceDateIso: string
  expectedNextOrdinal: number
  expectedTemplateVersion: number
  boss?: SpliitBoss
}

export type SharedExpenseRecurrencePublicationSkipReason =
  | 'series_missing'
  | 'series_not_active'
  | 'creator_mismatch'
  | 'no_live_occurrence'
  | 'draft_missing'
  | 'draft_already_linked'
  | 'expense_mismatch'
  | 'template_version_changed'
  | 'sequence_mismatch'
  | 'ordinal_mismatch'
  | 'date_mismatch'
  | 'ordinal_date_mismatch'
  | 'past_end'
  | 'sequence_already_created'

export class SharedExpenseRecurrencePublicationSkippedError extends Error {
  constructor(readonly reason: SharedExpenseRecurrencePublicationSkipReason) {
    super(`Shared expense recurrence publication skipped: ${reason}`)
    this.name = 'SharedExpenseRecurrencePublicationSkippedError'
  }
}

/**
 * Publication guard intended to run inside `createSharedExpense`'s canonical
 * transaction after its draft lock. It locks the recurrence series, revalidates
 * that the occurrence was not cancelled/edited/erased after the worker
 * snapshot, links the fresh occurrence to the series, and advances the cursor
 * (including enqueueing the next occurrence) in the same transaction as
 * publication.
 *
 * Throwing aborts the whole publication transaction, so a cancelled or edited
 * schedule can never leave a published orphan or a duplicate occurrence.
 */
export async function applySharedExpenseRecurrencePublicationGuard(
  context: SharedExpenseRecurrencePublicationGuardContext,
  expectation: SharedExpenseRecurrenceGuardExpectation,
): Promise<void> {
  const { tx, sharedExpenseId, expenseId, accountId } = context
  await lockSharedExpense(tx, sharedExpenseId)
  await tx.$queryRaw`SELECT "id" FROM "SharedExpenseRecurringSeries" WHERE "id" = ${expectation.seriesId} FOR UPDATE`

  const series = await tx.sharedExpenseRecurringSeries.findUnique({
    where: { id: expectation.seriesId },
  })
  if (!series) {
    throw new SharedExpenseRecurrencePublicationSkippedError('series_missing')
  }
  const draft = await tx.sharedExpense.findUnique({
    where: { id: sharedExpenseId },
    select: {
      id: true,
      expenseId: true,
      createdByAccountId: true,
      recurringSeriesId: true,
      recurrenceSequence: true,
    },
  })
  if (!draft) {
    throw new SharedExpenseRecurrencePublicationSkippedError('draft_missing')
  }

  if (
    draft.recurringSeriesId === expectation.seriesId &&
    draft.recurrenceSequence === expectation.sequence &&
    draft.expenseId === expenseId &&
    series.occurrencesCreated >= expectation.sequence
  ) {
    // Duplicate delivery/replay after the cursor already advanced: idempotent.
    return
  }
  if (series.occurrencesCreated >= expectation.sequence) {
    throw new SharedExpenseRecurrencePublicationSkippedError(
      'sequence_already_created',
    )
  }
  if (draft.recurringSeriesId !== null || draft.recurrenceSequence !== null) {
    throw new SharedExpenseRecurrencePublicationSkippedError(
      'draft_already_linked',
    )
  }
  if (series.status !== RecurringExpenseSeriesStatus.ACTIVE) {
    throw new SharedExpenseRecurrencePublicationSkippedError(
      'series_not_active',
    )
  }
  if (
    series.creatorAccountId === null ||
    series.creatorAccountId !== accountId
  ) {
    throw new SharedExpenseRecurrencePublicationSkippedError('creator_mismatch')
  }
  if (draft.createdByAccountId !== accountId) {
    throw new SharedExpenseRecurrencePublicationSkippedError('creator_mismatch')
  }
  if (draft.expenseId !== expenseId) {
    throw new SharedExpenseRecurrencePublicationSkippedError('expense_mismatch')
  }
  const liveOccurrenceCount = await tx.sharedExpense.count({
    where: {
      recurringSeriesId: series.id,
      id: { not: sharedExpenseId },
      expenseId: { not: null },
    },
  })
  if (liveOccurrenceCount === 0) {
    throw new SharedExpenseRecurrencePublicationSkippedError(
      'no_live_occurrence',
    )
  }
  if (series.templateVersion !== expectation.expectedTemplateVersion) {
    throw new SharedExpenseRecurrencePublicationSkippedError(
      'template_version_changed',
    )
  }
  if (series.occurrencesCreated + 1 !== expectation.sequence) {
    throw new SharedExpenseRecurrencePublicationSkippedError(
      'sequence_mismatch',
    )
  }
  if (series.nextOccurrenceOrdinal !== expectation.expectedNextOrdinal) {
    throw new SharedExpenseRecurrencePublicationSkippedError('ordinal_mismatch')
  }
  if (
    series.nextOccurrenceDate.toISOString().slice(0, 10) !==
    expectation.occurrenceDateIso
  ) {
    throw new SharedExpenseRecurrencePublicationSkippedError('date_mismatch')
  }
  const expectedDate = calculateRecurrenceDate(
    series.anchorDate,
    series.frequency,
    series.interval,
    series.nextOccurrenceOrdinal,
  )
  if (
    expectedDate.toISOString().slice(0, 10) !== expectation.occurrenceDateIso
  ) {
    throw new SharedExpenseRecurrencePublicationSkippedError(
      'ordinal_date_mismatch',
    )
  }
  if (
    (series.endType === 'COUNT' &&
      series.occurrenceLimit !== null &&
      expectation.sequence > series.occurrenceLimit) ||
    (series.endType === 'DATE' &&
      series.endDate !== null &&
      expectation.occurrenceDate.getTime() > series.endDate.getTime())
  ) {
    throw new SharedExpenseRecurrencePublicationSkippedError('past_end')
  }

  await tx.sharedExpense.update({
    where: { id: sharedExpenseId },
    data: {
      expenseId,
      recurringSeriesId: series.id,
      recurrenceSequence: expectation.sequence,
    },
  })
  await advanceSharedExpenseRecurrenceSeries(tx, {
    seriesId: series.id,
    sequence: expectation.sequence,
    occurrenceDate: expectation.occurrenceDate,
    boss: expectation.boss,
  })
}

export function createSharedExpenseRecurrencePublicationGuard(
  expectation: SharedExpenseRecurrenceGuardExpectation,
): SharedExpenseRecurrencePublicationGuard {
  return (context) =>
    applySharedExpenseRecurrencePublicationGuard(context, expectation)
}
