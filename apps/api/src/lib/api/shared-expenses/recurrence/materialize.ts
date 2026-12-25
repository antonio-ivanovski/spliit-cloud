import { prisma, RecurringExpenseSeriesStatus } from '@spliit/db'
import {
  calculateRecurrenceDate,
  sharedExpenseRecurrenceTemplateSchema,
  wallTimeToUtc,
} from '@spliit/domain'
import type { SpliitBoss } from '@spliit/jobs'

import { createSharedExpense, startSharedExpenseDraft } from '../mutations'
import { advanceSharedExpenseRecurrenceSeries } from './advance'
import {
  createSharedExpenseRecurrencePublicationGuard,
  SharedExpenseRecurrencePublicationSkippedError,
} from './guard'
import { rescheduleSharedExpenseRecurrenceMaterialization } from './jobs'
import {
  buildSharedExpenseOccurrenceExpense,
  deterministicSharedExpenseRecurrenceRequestId,
  mapDraftParticipantsToTemplateKeys,
} from './template'

export { advanceSharedExpenseRecurrenceSeries } from './advance'

export type SharedExpenseRecurrenceMaterializationPayload = {
  seriesId: string
  sequence: number
  occurrenceDate: string
}

export type SharedExpenseRecurrenceMaterializationResult = {
  created: boolean
  sharedExpenseId?: string
  expenseId?: string
  seriesId?: string
  sequence?: number
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function parseOccurrenceDate(value: string): Date {
  const dateIso = value.slice(0, 10)
  if (!ISO_DATE_RE.test(dateIso)) {
    throw new RangeError('Invalid shared expense recurrence occurrence date')
  }
  const parsed = new Date(`${dateIso}T00:00:00.000Z`)
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== dateIso
  ) {
    throw new RangeError('Invalid shared expense recurrence occurrence date')
  }
  return parsed
}

/**
 * Materialize exactly one shared-expense occurrence. Each occurrence gets its
 * own draft (fresh ledger + participant rows), its own canonical expense, and
 * deterministic per-occurrence request ids so worker retries replay instead of
 * duplicating. FX is resolved by createSharedExpense for the occurrence date;
 * source receipts/documents are never copied.
 *
 * Publication is linked and the series cursor advances through the recurrence
 * guard inside createSharedExpense's own transaction, so publication, linking
 * and cursor advancement commit or roll back together.
 */
export async function materializeSharedExpenseRecurrence(
  payload: SharedExpenseRecurrenceMaterializationPayload,
  existingBoss?: SpliitBoss,
): Promise<SharedExpenseRecurrenceMaterializationResult> {
  if (!Number.isInteger(payload.sequence) || payload.sequence < 1) {
    return { created: false }
  }
  const occurrenceDate = parseOccurrenceDate(payload.occurrenceDate)
  const occurrenceDateIso = occurrenceDate.toISOString().slice(0, 10)

  const snapshot = await prisma.sharedExpenseRecurringSeries.findUnique({
    where: { id: payload.seriesId },
  })
  if (
    !snapshot ||
    snapshot.creatorAccountId === null ||
    snapshot.status !== RecurringExpenseSeriesStatus.ACTIVE
  ) {
    return { created: false }
  }
  if (snapshot.occurrencesCreated + 1 !== payload.sequence) {
    return { created: false }
  }
  if (
    snapshot.nextOccurrenceDate.toISOString().slice(0, 10) !== occurrenceDateIso
  ) {
    return { created: false }
  }
  if (
    snapshot.endType === 'COUNT' &&
    snapshot.occurrenceLimit !== null &&
    payload.sequence > snapshot.occurrenceLimit
  ) {
    return { created: false }
  }
  if (
    snapshot.endType === 'DATE' &&
    snapshot.endDate !== null &&
    occurrenceDate.getTime() > snapshot.endDate.getTime()
  ) {
    return { created: false }
  }
  const expectedDate = calculateRecurrenceDate(
    snapshot.anchorDate,
    snapshot.frequency,
    snapshot.interval,
    snapshot.nextOccurrenceOrdinal,
  )
  if (expectedDate.toISOString().slice(0, 10) !== occurrenceDateIso) {
    return { created: false }
  }

  const existing = await prisma.sharedExpense.findUnique({
    where: {
      recurringSeriesId_recurrenceSequence: {
        recurringSeriesId: snapshot.id,
        recurrenceSequence: payload.sequence,
      },
    },
    select: { id: true, expenseId: true },
  })
  if (existing) {
    // Recover a crash that linked the occurrence but did not advance the cursor.
    await prisma.$transaction((tx) =>
      advanceSharedExpenseRecurrenceSeries(tx, {
        seriesId: snapshot.id,
        sequence: payload.sequence,
        occurrenceDate,
        boss: existingBoss,
      }),
    )
    return {
      created: false,
      sharedExpenseId: existing.id,
      ...(existing.expenseId ? { expenseId: existing.expenseId } : {}),
      seriesId: snapshot.id,
      sequence: payload.sequence,
    }
  }

  const scheduledAt = wallTimeToUtc(
    occurrenceDateIso,
    snapshot.anchorTimeMinutes,
    snapshot.timeZone,
  )
  if (existingBoss && scheduledAt.getTime() > Date.now()) {
    await prisma.$transaction((tx) =>
      rescheduleSharedExpenseRecurrenceMaterialization(
        tx,
        {
          seriesId: snapshot.id,
          sequence: payload.sequence,
          occurrenceDate,
        },
        existingBoss,
      ),
    )
    return { created: false }
  }

  const template = sharedExpenseRecurrenceTemplateSchema.parse(
    snapshot.template,
  )
  const draftRequestId = deterministicSharedExpenseRecurrenceRequestId({
    seriesId: snapshot.id,
    sequence: payload.sequence,
    occurrenceDate: occurrenceDateIso,
    templateVersion: snapshot.templateVersion,
    stage: 'draft',
  })
  const draft = await startSharedExpenseDraft({
    requestId: draftRequestId,
    friendGroupIds: template.friendGroupIds,
    currencyCode: template.currency.currencyCode ?? undefined,
    accountId: snapshot.creatorAccountId,
  })
  if (
    draft.currency !== template.currency.currency ||
    (draft.currencyCode ?? null) !== template.currency.currencyCode
  ) {
    throw new Error(
      'Shared expense recurrence draft currency changed from its template',
    )
  }

  const participantIdsByKey = mapDraftParticipantsToTemplateKeys({
    creatorAccountId: snapshot.creatorAccountId,
    friendGroupIds: template.friendGroupIds,
    participants: draft.participants,
  })
  const occurrenceExpense = buildSharedExpenseOccurrenceExpense({
    template,
    participantIdsByKey,
    expenseDate: wallTimeToUtc(
      occurrenceDateIso,
      snapshot.anchorTimeMinutes,
      snapshot.timeZone,
    ),
    expenseTimeZone: snapshot.timeZone,
  })
  const createRequestId = deterministicSharedExpenseRecurrenceRequestId({
    seriesId: snapshot.id,
    sequence: payload.sequence,
    occurrenceDate: occurrenceDateIso,
    templateVersion: snapshot.templateVersion,
    stage: 'create',
  })

  const expectation = {
    seriesId: snapshot.id,
    sequence: payload.sequence,
    occurrenceDate,
    occurrenceDateIso,
    expectedNextOrdinal: snapshot.nextOccurrenceOrdinal,
    expectedTemplateVersion: snapshot.templateVersion,
    boss: existingBoss,
  }
  const recurrenceGuard =
    createSharedExpenseRecurrencePublicationGuard(expectation)

  let created: Awaited<ReturnType<typeof createSharedExpense>>
  try {
    created = await createSharedExpense({
      sharedExpenseId: draft.id,
      requestId: createRequestId,
      expense: occurrenceExpense,
      accountId: snapshot.creatorAccountId,
      recurrenceGuard,
    })
  } catch (error) {
    if (error instanceof SharedExpenseRecurrencePublicationSkippedError) {
      return {
        created: false,
        seriesId: snapshot.id,
        sequence: payload.sequence,
      }
    }
    throw error
  }

  return {
    created: true,
    sharedExpenseId: draft.id,
    expenseId: created.expenseId,
    seriesId: snapshot.id,
    sequence: payload.sequence,
  }
}
