import {
  RecurringExpenseSeriesStatus,
  type Prisma,
  type SharedExpenseRecurringSeries,
} from '@spliit/db'
import { calculateRecurrenceDate } from '@spliit/domain'
import type { SpliitBoss } from '@spliit/jobs'

import { endReached } from '../../recurrence/template'
import { enqueueSharedExpenseRecurrenceMaterialization } from './jobs'

export function seriesCompletedAfterOccurrence(
  series: Pick<
    SharedExpenseRecurringSeries,
    'endType' | 'occurrenceLimit' | 'endDate'
  >,
  sequence: number,
  occurrenceDate: Date,
  nextDate: Date,
): boolean {
  return (
    endReached(series, sequence, occurrenceDate) ||
    (series.endType === 'DATE' &&
      series.endDate !== null &&
      nextDate.getTime() > series.endDate.getTime())
  )
}

/**
 * Advance the series cursor after its occurrence row exists. Runs under a row
 * lock so duplicate worker deliveries and concurrent controls converge on one
 * cursor update and enqueue at most one next occurrence.
 */
export async function advanceSharedExpenseRecurrenceSeries(
  tx: Prisma.TransactionClient,
  args: {
    seriesId: string
    sequence: number
    occurrenceDate: Date
    boss?: SpliitBoss
  },
): Promise<SharedExpenseRecurringSeries | null> {
  await tx.$queryRaw`SELECT "id" FROM "SharedExpenseRecurringSeries" WHERE "id" = ${args.seriesId} FOR UPDATE`
  const series = await tx.sharedExpenseRecurringSeries.findUnique({
    where: { id: args.seriesId },
  })
  if (!series) return null
  if (series.occurrencesCreated >= args.sequence) return series
  if (series.occurrencesCreated + 1 !== args.sequence) return series

  const nextOrdinal = series.nextOccurrenceOrdinal + 1
  const nextDate = calculateRecurrenceDate(
    series.anchorDate,
    series.frequency,
    series.interval,
    nextOrdinal,
  )
  const completed = seriesCompletedAfterOccurrence(
    series,
    args.sequence,
    args.occurrenceDate,
    nextDate,
  )
  const terminal =
    series.status === RecurringExpenseSeriesStatus.CANCELLED ||
    series.status === RecurringExpenseSeriesStatus.COMPLETED
  const status = terminal
    ? series.status
    : completed
      ? RecurringExpenseSeriesStatus.COMPLETED
      : series.status === RecurringExpenseSeriesStatus.PAUSED
        ? RecurringExpenseSeriesStatus.PAUSED
        : RecurringExpenseSeriesStatus.ACTIVE

  const updated = await tx.sharedExpenseRecurringSeries.update({
    where: { id: series.id },
    data: {
      occurrencesCreated: args.sequence,
      nextOccurrenceOrdinal: nextOrdinal,
      nextOccurrenceDate: nextDate,
      status,
      version: { increment: 1 },
      templateVersion: { increment: 1 },
    },
  })

  if (status === RecurringExpenseSeriesStatus.ACTIVE && !completed) {
    await enqueueSharedExpenseRecurrenceMaterialization(
      tx,
      {
        seriesId: series.id,
        sequence: args.sequence + 1,
        occurrenceDate: nextDate,
      },
      args.boss,
    )
  }
  return updated
}
