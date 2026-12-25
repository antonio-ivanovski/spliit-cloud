import { TRPCError } from '@trpc/server'

import {
  prisma,
  RecurrenceEndType,
  RecurringExpenseSeriesStatus,
} from '@spliit/db'
import type { Prisma, RecurrenceFrequency } from '@spliit/db'
import {
  calculateRecurrenceDate,
  utcToWallTime,
  validateRecurrenceConfig,
  wallTimeToUtc,
  type RecurrenceConfig,
} from '@spliit/domain'
import { JOB_NAMES, sendJob, type SpliitBoss } from '@spliit/jobs'

import {
  initialSeriesCompleted,
  recurrenceJobStartAfter,
  toRecurrenceConfig,
  toSeriesFields,
} from '../../recurrence/template'
import { randomId } from '../../shared'
import { lockSharedExpense, requireActiveSharedExpenseAccess } from '../access'
import {
  enqueueSharedExpenseRecurrenceMaterialization,
  rescheduleSharedExpenseRecurrenceMaterialization,
  sharedExpenseRecurrenceSingletonKey,
} from './jobs'
import {
  buildSharedExpenseRecurrenceTemplate,
  sharedExpenseRecurrenceSourceSelect,
} from './template'

export type SharedExpenseRecurrenceView = {
  id: string
  status: RecurringExpenseSeriesStatus
  config: RecurrenceConfig
  timeZone: string
  anchorTimeMinutes: number
  anchorDate: Date
  anchorSequence: number
  nextOccurrenceDate: Date
  nextOccurrenceOrdinal: number
  occurrencesCreated: number
  creatorAccountId: string | null
  version: number
  templateVersion: number
  canManage: boolean
  canPause: boolean
  canResume: boolean
  canCancel: boolean
}

export type SharedExpenseRecurrenceState = {
  sharedExpenseId: string
  canManage: boolean
  recurrence: SharedExpenseRecurrenceView | null
}

type SeriesRow = {
  id: string
  status: RecurringExpenseSeriesStatus
  timeZone: string
  anchorTimeMinutes: number
  frequency: RecurrenceFrequency
  interval: number
  anchorDate: Date
  anchorSequence: number
  nextOccurrenceDate: Date
  nextOccurrenceOrdinal: number
  endType: RecurrenceEndType
  occurrenceLimit: number | null
  endDate: Date | null
  occurrencesCreated: number
  creatorAccountId: string | null
  version: number
  templateVersion: number
}

function toView(
  series: SeriesRow,
  canManage: boolean,
): SharedExpenseRecurrenceView {
  const canControl =
    canManage &&
    (series.status === RecurringExpenseSeriesStatus.ACTIVE ||
      series.status === RecurringExpenseSeriesStatus.PAUSED)
  return {
    id: series.id,
    status: series.status,
    config: toRecurrenceConfig(series),
    timeZone: series.timeZone,
    anchorTimeMinutes: series.anchorTimeMinutes,
    anchorDate: series.anchorDate,
    anchorSequence: series.anchorSequence,
    nextOccurrenceDate: series.nextOccurrenceDate,
    nextOccurrenceOrdinal: series.nextOccurrenceOrdinal,
    occurrencesCreated: series.occurrencesCreated,
    creatorAccountId: series.creatorAccountId,
    version: series.version,
    templateVersion: series.templateVersion,
    canManage,
    canPause:
      canControl && series.status === RecurringExpenseSeriesStatus.ACTIVE,
    canResume:
      canControl && series.status === RecurringExpenseSeriesStatus.PAUSED,
    canCancel: canControl,
  }
}

function dateOnlyUtc(dateIso: string): Date {
  return new Date(`${dateIso}T00:00:00.000Z`)
}

function isSeriesFinished(
  series: Pick<
    SharedExpenseRecurringSeriesRow,
    'endType' | 'occurrenceLimit' | 'endDate'
  >,
  nextSequence: number,
  nextDate: Date,
): boolean {
  if (series.endType === RecurrenceEndType.COUNT) {
    return (
      series.occurrenceLimit !== null && nextSequence > series.occurrenceLimit
    )
  }
  if (series.endType === RecurrenceEndType.DATE) {
    return (
      series.endDate !== null && nextDate.getTime() > series.endDate.getTime()
    )
  }
  return false
}

type SharedExpenseRecurringSeriesRow = {
  endType: RecurrenceEndType
  occurrenceLimit: number | null
  endDate: Date | null
}

async function lockSharedExpenseRecurringSeries(
  tx: Prisma.TransactionClient,
  seriesId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "SharedExpenseRecurringSeries" WHERE "id" = ${seriesId} FOR UPDATE`
}

export async function getSharedExpenseRecurrence(args: {
  sharedExpenseId: string
  accountId: string
}): Promise<SharedExpenseRecurrenceState> {
  await requireActiveSharedExpenseAccess({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
  })
  const shared = await prisma.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: {
      id: true,
      expenseId: true,
      createdByAccountId: true,
      recurringSeriesId: true,
    },
  })
  if (!shared) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense not found',
    })
  }
  const series = shared.recurringSeriesId
    ? await prisma.sharedExpenseRecurringSeries.findUnique({
        where: { id: shared.recurringSeriesId },
      })
    : null
  const canManage =
    shared.expenseId !== null &&
    (series
      ? series.creatorAccountId === args.accountId
      : shared.createdByAccountId === args.accountId)
  return {
    sharedExpenseId: shared.id,
    canManage,
    recurrence: series ? toView(series, canManage) : null,
  }
}

async function loadSeriesForControl(
  tx: Prisma.TransactionClient,
  args: { sharedExpenseId: string; accountId: string },
) {
  await lockSharedExpense(tx, args.sharedExpenseId)
  await requireActiveSharedExpenseAccess({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
    client: tx,
  })
  const shared = await tx.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: { recurringSeriesId: true },
  })
  if (!shared?.recurringSeriesId) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'No repeating schedule exists for this shared expense',
    })
  }
  const seriesId = shared.recurringSeriesId
  await lockSharedExpenseRecurringSeries(tx, seriesId)
  const series = await tx.sharedExpenseRecurringSeries.findUnique({
    where: { id: seriesId },
  })
  if (!series) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense schedule not found',
    })
  }
  if (series.creatorAccountId !== args.accountId) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Only the creator can manage this repeating schedule',
    })
  }
  return series
}

export async function setSharedExpenseRecurrence(args: {
  sharedExpenseId: string
  config: RecurrenceConfig
  accountId: string
  boss?: SpliitBoss
}): Promise<SharedExpenseRecurrenceState> {
  return prisma.$transaction(async (tx) => {
    await lockSharedExpense(tx, args.sharedExpenseId)
    await requireActiveSharedExpenseAccess({
      sharedExpenseId: args.sharedExpenseId,
      accountId: args.accountId,
      client: tx,
    })
    const source = await tx.sharedExpense.findUnique({
      where: { id: args.sharedExpenseId },
      select: sharedExpenseRecurrenceSourceSelect,
    })
    if (!source) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Shared expense not found',
      })
    }
    if (!source.expense) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'Save the shared expense before setting up a repeating schedule',
      })
    }
    if (
      !source.recurringSeriesId &&
      source.createdByAccountId !== args.accountId
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only the shared expense creator can set up repeating',
      })
    }

    const template = await buildSharedExpenseRecurrenceTemplate({
      client: tx,
      source,
      creatorAccountId: args.accountId,
    })

    if (!source.recurringSeriesId) {
      const wall = utcToWallTime(
        source.expense.expenseDate,
        source.expense.expenseTimeZone,
      )
      const anchorDate = dateOnlyUtc(wall.dateIso)
      const config = validateRecurrenceConfig(args.config, anchorDate)
      const fields = toSeriesFields(config)
      const nextOccurrenceOrdinal = 2
      const nextOccurrenceDate = calculateRecurrenceDate(
        anchorDate,
        fields.frequency,
        fields.interval,
        nextOccurrenceOrdinal,
      )
      const completed = initialSeriesCompleted(
        fields,
        anchorDate,
        nextOccurrenceDate,
      )
      const seriesId = randomId()
      const created = await tx.sharedExpenseRecurringSeries.create({
        data: {
          id: seriesId,
          creatorAccountId: args.accountId,
          timeZone: source.expense.expenseTimeZone,
          anchorTimeMinutes: wall.timeMinutes,
          frequency: fields.frequency,
          interval: fields.interval,
          anchorDate,
          nextOccurrenceDate,
          nextOccurrenceOrdinal,
          endType: fields.endType,
          occurrenceLimit: fields.occurrenceLimit,
          endDate: fields.endDate,
          occurrencesCreated: 1,
          status: completed
            ? RecurringExpenseSeriesStatus.COMPLETED
            : RecurringExpenseSeriesStatus.ACTIVE,
          template: template as never,
        },
      })
      await tx.sharedExpense.update({
        where: { id: args.sharedExpenseId },
        data: { recurringSeriesId: seriesId, recurrenceSequence: 1 },
      })
      if (!completed) {
        await enqueueSharedExpenseRecurrenceMaterialization(
          tx,
          {
            seriesId,
            sequence: 2,
            occurrenceDate: nextOccurrenceDate,
          },
          args.boss,
        )
      }
      return {
        sharedExpenseId: args.sharedExpenseId,
        canManage: true,
        recurrence: toView(created, true),
      }
    }

    const seriesId = source.recurringSeriesId
    await lockSharedExpenseRecurringSeries(tx, seriesId)
    const existing = await tx.sharedExpenseRecurringSeries.findUnique({
      where: { id: seriesId },
    })
    if (!existing) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Shared expense schedule not found',
      })
    }
    if (existing.creatorAccountId !== args.accountId) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only the creator can manage this repeating schedule',
      })
    }
    if (
      existing.status === RecurringExpenseSeriesStatus.CANCELLED ||
      existing.status === RecurringExpenseSeriesStatus.COMPLETED
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'This repeating schedule has ended',
      })
    }
    const config = validateRecurrenceConfig(args.config, existing.anchorDate)
    const fields = toSeriesFields(config)
    const nextSequence = existing.occurrencesCreated + 1
    const nextOccurrenceDate = calculateRecurrenceDate(
      existing.anchorDate,
      fields.frequency,
      fields.interval,
      existing.nextOccurrenceOrdinal,
    )
    const completed = isSeriesFinished(fields, nextSequence, nextOccurrenceDate)
    const status = completed
      ? RecurringExpenseSeriesStatus.COMPLETED
      : existing.status === RecurringExpenseSeriesStatus.PAUSED
        ? RecurringExpenseSeriesStatus.PAUSED
        : RecurringExpenseSeriesStatus.ACTIVE
    const updated = await tx.sharedExpenseRecurringSeries.update({
      where: { id: existing.id },
      data: {
        frequency: fields.frequency,
        interval: fields.interval,
        endType: fields.endType,
        occurrenceLimit: fields.occurrenceLimit,
        endDate: fields.endDate,
        nextOccurrenceDate,
        status,
        template: template as never,
        version: { increment: 1 },
        templateVersion: { increment: 1 },
      },
    })
    if (!completed && status === RecurringExpenseSeriesStatus.ACTIVE) {
      await rescheduleSharedExpenseRecurrenceMaterialization(
        tx,
        {
          seriesId: existing.id,
          sequence: nextSequence,
          occurrenceDate: nextOccurrenceDate,
        },
        args.boss,
      )
    }
    return {
      sharedExpenseId: args.sharedExpenseId,
      canManage: true,
      recurrence: toView(updated, true),
    }
  })
}

export async function pauseSharedExpenseRecurrence(args: {
  sharedExpenseId: string
  accountId: string
}): Promise<SharedExpenseRecurrenceState> {
  return prisma.$transaction(async (tx) => {
    const series = await loadSeriesForControl(tx, args)
    if (series.status === RecurringExpenseSeriesStatus.PAUSED) {
      return {
        sharedExpenseId: args.sharedExpenseId,
        canManage: true,
        recurrence: toView(series, true),
      }
    }
    if (series.status !== RecurringExpenseSeriesStatus.ACTIVE) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Only active schedules can be paused',
      })
    }
    const updated = await tx.sharedExpenseRecurringSeries.update({
      where: { id: series.id },
      data: {
        status: RecurringExpenseSeriesStatus.PAUSED,
        version: { increment: 1 },
        templateVersion: { increment: 1 },
      },
    })
    return {
      sharedExpenseId: args.sharedExpenseId,
      canManage: true,
      recurrence: toView(updated, true),
    }
  })
}

export async function resumeSharedExpenseRecurrence(args: {
  sharedExpenseId: string
  accountId: string
  boss?: SpliitBoss
}): Promise<SharedExpenseRecurrenceState> {
  return prisma.$transaction(async (tx) => {
    const series = await loadSeriesForControl(tx, args)
    if (series.status === RecurringExpenseSeriesStatus.ACTIVE) {
      return {
        sharedExpenseId: args.sharedExpenseId,
        canManage: true,
        recurrence: toView(series, true),
      }
    }
    if (series.status !== RecurringExpenseSeriesStatus.PAUSED) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Only paused schedules can be resumed',
      })
    }
    const now = new Date()
    let ordinal = Math.max(1, series.nextOccurrenceOrdinal)
    let nextDate = calculateRecurrenceDate(
      series.anchorDate,
      series.frequency,
      series.interval,
      ordinal,
    )
    let guard = 0
    while (
      wallTimeToUtc(
        nextDate.toISOString().slice(0, 10),
        series.anchorTimeMinutes,
        series.timeZone,
      ).getTime() <= now.getTime()
    ) {
      if (isSeriesFinished(series, series.occurrencesCreated + 1, nextDate)) {
        break
      }
      ordinal += 1
      nextDate = calculateRecurrenceDate(
        series.anchorDate,
        series.frequency,
        series.interval,
        ordinal,
      )
      guard += 1
      if (guard > 100_000) {
        throw new Error(
          'Shared expense recurrence resume exceeded safety bound',
        )
      }
    }
    const nextSequence = series.occurrencesCreated + 1
    const completed = isSeriesFinished(series, nextSequence, nextDate)
    const updated = await tx.sharedExpenseRecurringSeries.update({
      where: { id: series.id },
      data: {
        status: completed
          ? RecurringExpenseSeriesStatus.COMPLETED
          : RecurringExpenseSeriesStatus.ACTIVE,
        nextOccurrenceDate: nextDate,
        nextOccurrenceOrdinal: ordinal,
        version: { increment: 1 },
        templateVersion: { increment: 1 },
      },
    })
    if (!completed) {
      await enqueueSharedExpenseRecurrenceMaterialization(
        tx,
        {
          seriesId: series.id,
          sequence: nextSequence,
          occurrenceDate: nextDate,
        },
        args.boss,
      )
    }
    return {
      sharedExpenseId: args.sharedExpenseId,
      canManage: true,
      recurrence: toView(updated, true),
    }
  })
}

export async function cancelSharedExpenseRecurrence(args: {
  sharedExpenseId: string
  accountId: string
}): Promise<SharedExpenseRecurrenceState> {
  return prisma.$transaction(async (tx) => {
    const series = await loadSeriesForControl(tx, args)
    if (series.status === RecurringExpenseSeriesStatus.CANCELLED) {
      return {
        sharedExpenseId: args.sharedExpenseId,
        canManage: true,
        recurrence: toView(series, true),
      }
    }
    if (series.status === RecurringExpenseSeriesStatus.COMPLETED) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Completed schedules cannot be cancelled',
      })
    }
    const updated = await tx.sharedExpenseRecurringSeries.update({
      where: { id: series.id },
      data: {
        status: RecurringExpenseSeriesStatus.CANCELLED,
        version: { increment: 1 },
        templateVersion: { increment: 1 },
      },
    })
    return {
      sharedExpenseId: args.sharedExpenseId,
      canManage: true,
      recurrence: toView(updated, true),
    }
  })
}

export type StrandedSharedExpenseRecurrenceCancellation = {
  scanned: number
  cancelled: number
}

/**
 * Cancel live shared-expense series that can no longer materialize safely: the
 * creator account was erased (FK SetNull) or every linked occurrence was
 * deleted. Emits a warning for each cancellation so operators can trace it.
 */
export async function cancelStrandedSharedExpenseRecurrenceSeries(
  options: { limit?: number } = {},
): Promise<StrandedSharedExpenseRecurrenceCancellation> {
  const candidates = await prisma.sharedExpenseRecurringSeries.findMany({
    where: {
      status: {
        in: [
          RecurringExpenseSeriesStatus.ACTIVE,
          RecurringExpenseSeriesStatus.PAUSED,
        ],
      },
      OR: [{ creatorAccountId: null }, { sharedExpenses: { none: {} } }],
    },
    take: options.limit ?? 100,
    orderBy: { id: 'asc' },
    select: { id: true, creatorAccountId: true },
  })
  let cancelled = 0
  for (const candidate of candidates) {
    const result = await prisma.sharedExpenseRecurringSeries.updateMany({
      where: {
        id: candidate.id,
        status: {
          in: [
            RecurringExpenseSeriesStatus.ACTIVE,
            RecurringExpenseSeriesStatus.PAUSED,
          ],
        },
        OR: [{ creatorAccountId: null }, { sharedExpenses: { none: {} } }],
      },
      data: {
        status: RecurringExpenseSeriesStatus.CANCELLED,
        version: { increment: 1 },
        templateVersion: { increment: 1 },
      },
    })
    if (result.count !== 1) continue
    cancelled += 1
    const reason =
      candidate.creatorAccountId === null ? 'creator_missing' : 'no_occurrences'
    console.warn(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'warning',
        component: 'shared-expense-recurrence-reconcile',
        message: 'cancelled stranded recurring shared-expense series',
        seriesId: candidate.id,
        reason,
      }),
    )
  }
  return { scanned: candidates.length, cancelled }
}

/**
 * Bounded reconciliation page for due active shared-expense series. Only the
 * shared-expense model is queried; group recurring series/archival processing
 * never sees these rows.
 */
export async function reconcileDueSharedExpenseRecurrences(
  boss: SpliitBoss,
  options: { cursor?: string } = {},
): Promise<number> {
  await cancelStrandedSharedExpenseRecurrenceSeries()
  const pageSize = 250
  const now = new Date()
  const safeDateHorizon = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  )
  const due = await prisma.sharedExpenseRecurringSeries.findMany({
    where: {
      status: RecurringExpenseSeriesStatus.ACTIVE,
      creatorAccountId: { not: null },
      nextOccurrenceDate: { lte: safeDateHorizon },
    },
    ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
    take: pageSize,
    orderBy: { id: 'asc' },
    select: {
      id: true,
      occurrencesCreated: true,
      nextOccurrenceDate: true,
      timeZone: true,
      anchorTimeMinutes: true,
    },
  })
  for (const series of due) {
    const startAfter = recurrenceJobStartAfter(
      series.nextOccurrenceDate,
      series.timeZone,
      series.anchorTimeMinutes,
      now,
    )
    if (startAfter) continue
    const payload = {
      seriesId: series.id,
      sequence: series.occurrencesCreated + 1,
      occurrenceDate: series.nextOccurrenceDate.toISOString().slice(0, 10),
    }
    try {
      await sendJob(
        boss,
        JOB_NAMES.MATERIALIZE_SHARED_EXPENSE_RECURRENCE,
        payload,
        {
          singletonKey: sharedExpenseRecurrenceSingletonKey(payload),
          startAfter: recurrenceJobStartAfter(
            series.nextOccurrenceDate,
            series.timeZone,
            series.anchorTimeMinutes,
          ),
        },
      )
    } catch (error) {
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: 'warning',
          component: 'shared-expense-recurrence-reconcile',
          message: 'skipped due series, materialization enqueue failed',
          seriesId: series.id,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }
  if (due.length === pageSize) {
    const cursor = due[due.length - 1]?.id
    if (cursor) {
      try {
        await sendJob(
          boss,
          JOB_NAMES.RECONCILE_SHARED_EXPENSE_RECURRENCES,
          { cursor },
          {
            singletonKey: `shared-expense-recurrence-reconciliation:${cursor}`,
          },
        )
      } catch (error) {
        console.warn(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: 'warning',
            component: 'shared-expense-recurrence-reconcile',
            message: 'skipped reconcile continuation, enqueue failed',
            cursor,
            error: error instanceof Error ? error.message : String(error),
          }),
        )
      }
    }
  }
  return due.length
}
