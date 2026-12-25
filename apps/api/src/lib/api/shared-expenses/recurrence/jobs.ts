import type { Prisma } from '@spliit/db'
import {
  bossTransactionDb,
  env as jobsEnv,
  JOB_NAMES,
  sendJob,
  SHARED_EXPENSE_RECURRENCE_MATERIALIZATION_DLQ,
  sharedExpenseRecurrenceMaterializationSingletonKey as sharedExpenseRecurrenceSingletonKey,
  type SpliitBoss,
} from '@spliit/jobs'

import { getApiBossForWrite } from '../../boss'
import { recurrenceJobStartAfter } from '../../recurrence/template'

export type SharedExpenseRecurrenceMaterializationJobPayload = {
  seriesId: string
  sequence: number
  occurrenceDate: string
}

export { sharedExpenseRecurrenceSingletonKey }

/** Enqueue through a transaction-bound pg-boss adapter, preserving atomicity. */
export async function enqueueSharedExpenseRecurrenceMaterialization(
  tx: Prisma.TransactionClient,
  payload: { seriesId: string; sequence: number; occurrenceDate: Date },
  existingBoss?: SpliitBoss,
) {
  if (!jobsEnv.JOBS_ENABLED) return null
  const scheduling = await tx.sharedExpenseRecurringSeries.findUnique({
    where: { id: payload.seriesId },
    select: { timeZone: true, anchorTimeMinutes: true },
  })
  if (!scheduling) return null
  const boss = existingBoss ?? (await getApiBossForWrite())
  const jobPayload: SharedExpenseRecurrenceMaterializationJobPayload = {
    seriesId: payload.seriesId,
    sequence: payload.sequence,
    occurrenceDate: payload.occurrenceDate.toISOString().slice(0, 10),
  }
  return sendJob(
    boss,
    JOB_NAMES.MATERIALIZE_SHARED_EXPENSE_RECURRENCE,
    jobPayload,
    {
      deadLetter: SHARED_EXPENSE_RECURRENCE_MATERIALIZATION_DLQ,
      startAfter: recurrenceJobStartAfter(
        payload.occurrenceDate,
        scheduling.timeZone,
        scheduling.anchorTimeMinutes,
      ),
      singletonKey: sharedExpenseRecurrenceSingletonKey(jobPayload),
      db: bossTransactionDb(tx),
    },
  )
}

/** Move the one pending occurrence when its wall-clock schedule changes. */
export async function rescheduleSharedExpenseRecurrenceMaterialization(
  tx: Prisma.TransactionClient,
  payload: { seriesId: string; sequence: number; occurrenceDate: Date },
  existingBoss?: SpliitBoss,
) {
  if (!jobsEnv.JOBS_ENABLED) return null
  const scheduling = await tx.sharedExpenseRecurringSeries.findUnique({
    where: { id: payload.seriesId },
    select: { timeZone: true, anchorTimeMinutes: true },
  })
  if (!scheduling) return null
  const boss = existingBoss ?? (await getApiBossForWrite())
  const jobPayload: SharedExpenseRecurrenceMaterializationJobPayload = {
    seriesId: payload.seriesId,
    sequence: payload.sequence,
    occurrenceDate: payload.occurrenceDate.toISOString().slice(0, 10),
  }
  const result = await boss.upsert(
    JOB_NAMES.MATERIALIZE_SHARED_EXPENSE_RECURRENCE,
    jobPayload,
    {
      singletonKey: sharedExpenseRecurrenceSingletonKey(jobPayload),
      startAfter:
        recurrenceJobStartAfter(
          payload.occurrenceDate,
          scheduling.timeZone,
          scheduling.anchorTimeMinutes,
        ) ?? new Date(),
      deadLetter: SHARED_EXPENSE_RECURRENCE_MATERIALIZATION_DLQ,
      db: bossTransactionDb(tx),
    },
  )
  return result.jobs[0] ?? null
}
