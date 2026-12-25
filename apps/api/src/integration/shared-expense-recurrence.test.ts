import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { prisma } from '@spliit/db'
import { expenseApiSchema } from '@spliit/domain'

import { createFriendLedger } from '../lib/api/friends'
import {
  createSharedExpense,
  deleteSharedExpense,
  startSharedExpenseDraft,
} from '../lib/api/shared-expenses'
import {
  cancelSharedExpenseRecurrence,
  createSharedExpenseRecurrencePublicationGuard,
  handleSharedExpenseRecurrenceDeletion,
  materializeSharedExpenseRecurrence,
  reconcileDueSharedExpenseRecurrences,
  setSharedExpenseRecurrence,
  type SharedExpenseRecurrenceGuardExpectation,
} from '../lib/api/shared-expenses/recurrence'
import { checkDbConnection, testRunId } from './setup'

await checkDbConnection()

const runId = testRunId()
const creator = `acct-recurrence-creator-${runId}`
const friend = `acct-recurrence-friend-${runId}`
const emails: Record<string, string> = {
  [creator]: `recurrence-creator-${runId}@test.example`,
  [friend]: `recurrence-friend-${runId}@test.example`,
}
const createdAccountIds = [creator, friend]
const trackedGroupIds = new Set<string>()
const trackedLedgerIds = new Set<string>()
const trackedSeriesIds = new Set<string>()

let activeFriendGroupId = ''
let pendingFriendGroupId = ''

async function createUser(accountId: string, name: string) {
  await prisma.user.create({
    data: {
      id: accountId,
      email: emails[accountId]!,
      emailVerified: true,
      name,
    },
  })
}

async function trackGroup(groupId: string) {
  trackedGroupIds.add(groupId)
  const group = await prisma.group.findUniqueOrThrow({
    where: { id: groupId },
    select: { ledgerId: true },
  })
  trackedLedgerIds.add(group.ledgerId)
  return groupId
}

function draftExpense(
  draft: Awaited<ReturnType<typeof startSharedExpenseDraft>>,
  args: { dateIso: string; title: string },
) {
  const creatorParticipant = draft.participants.find(
    (participant) => participant.accountId === creator,
  )
  if (!creatorParticipant) {
    throw new Error('draft creator participant missing')
  }
  const paidForParticipants = [
    creatorParticipant,
    ...draft.participants.filter(
      (participant) => participant.id !== creatorParticipant.id,
    ),
  ]
  return expenseApiSchema.parse({
    expenseDate: new Date(`${args.dateIso}T15:00:00.000Z`),
    expenseTimeZone: 'UTC',
    title: args.title,
    category: 'general',
    amount: 1200,
    paidBySplitMode: 'BY_AMOUNT',
    paidByList: [{ participant: creatorParticipant.id, shares: 1200 }],
    paidFor: paidForParticipants.map((participant) => ({
      participant: participant.id,
      shares: 1,
    })),
    isMultiPayer: false,
    splitMode: 'EVENLY',
    documents: [],
    recurrenceRule: 'NONE',
  })
}

async function createSourceSharedExpense(args: {
  dateIso: string
  title: string
  includePending?: boolean
}) {
  const draft = await startSharedExpenseDraft({
    requestId: randomUUID(),
    friendGroupIds: args.includePending
      ? [activeFriendGroupId, pendingFriendGroupId]
      : [activeFriendGroupId],
    currencyCode: 'USD',
    accountId: creator,
  })
  trackedLedgerIds.add(draft.ledgerId)
  await createSharedExpense({
    sharedExpenseId: draft.id,
    requestId: randomUUID(),
    expense: draftExpense(draft, args),
    accountId: creator,
  })
  return draft
}

async function createGuardDraft() {
  const draft = await startSharedExpenseDraft({
    requestId: randomUUID(),
    friendGroupIds: [activeFriendGroupId],
    currencyCode: 'USD',
    accountId: creator,
  })
  trackedLedgerIds.add(draft.ledgerId)
  return draft
}

async function readGuardExpectation(
  seriesId: string,
): Promise<SharedExpenseRecurrenceGuardExpectation> {
  const series = await prisma.sharedExpenseRecurringSeries.findUniqueOrThrow({
    where: { id: seriesId },
  })
  return {
    seriesId,
    sequence: series.occurrencesCreated + 1,
    occurrenceDate: series.nextOccurrenceDate,
    occurrenceDateIso: series.nextOccurrenceDate.toISOString().slice(0, 10),
    expectedNextOrdinal: series.nextOccurrenceOrdinal,
    expectedTemplateVersion: series.templateVersion,
  }
}

beforeAll(async () => {
  await createUser(creator, 'Recurrence Creator')
  await createUser(friend, 'Recurrence Friend')
  const active = await createFriendLedger({
    callerAccountId: creator,
    peer: { accountId: friend },
    currency: '$',
    currencyCode: 'USD',
  })
  activeFriendGroupId = await trackGroup(active.groupId)
  const pending = await createFriendLedger({
    callerAccountId: creator,
    peer: { link: true, temporaryName: 'Pending Recurrence Friend' },
    currency: '$',
    currencyCode: 'USD',
  })
  pendingFriendGroupId = await trackGroup(pending.groupId)
})

afterAll(async () => {
  const sharedRows = await prisma.sharedExpense
    .findMany({
      where: { createdByAccountId: { in: createdAccountIds } },
      select: { ledgerId: true },
    })
    .catch(() => [])
  for (const row of sharedRows) trackedLedgerIds.add(row.ledgerId)
  const seriesRows = await prisma.sharedExpenseRecurringSeries
    .findMany({
      where: {
        OR: [
          { creatorAccountId: { in: createdAccountIds } },
          { id: { in: [...trackedSeriesIds] } },
        ],
      },
      select: { id: true },
    })
    .catch(() => [])
  await prisma.sharedExpenseRecurringSeries
    .deleteMany({ where: { id: { in: seriesRows.map((row) => row.id) } } })
    .catch(() => {})
  for (const ledgerId of trackedLedgerIds) {
    await prisma.sharedExpense
      .deleteMany({ where: { ledgerId } })
      .catch(() => {})
    await prisma.expenseDocument
      .deleteMany({ where: { ledgerId } })
      .catch(() => {})
    await prisma.expense.deleteMany({ where: { ledgerId } }).catch(() => {})
    await prisma.ledger.delete({ where: { id: ledgerId } }).catch(() => {})
  }
  for (const groupId of trackedGroupIds) {
    await prisma.group.delete({ where: { id: groupId } }).catch(() => {})
  }
  await prisma.user
    .deleteMany({ where: { id: { in: createdAccountIds } } })
    .catch(() => {})
})

describe('shared expense recurrence materialization', () => {
  it('materializes fresh pending-remapped occurrences idempotently with COUNT termination', async () => {
    const source = await createSourceSharedExpense({
      dateIso: '2026-01-10',
      title: 'Recurring shared dinner',
      includePending: true,
    })
    const configured = await setSharedExpenseRecurrence({
      sharedExpenseId: source.id,
      accountId: creator,
      config: {
        frequency: 'MONTHLY',
        interval: 1,
        end: { type: 'COUNT', count: 3 },
      },
    })
    const series = configured.recurrence!
    trackedSeriesIds.add(series.id)

    const first = await materializeSharedExpenseRecurrence({
      seriesId: series.id,
      sequence: 2,
      occurrenceDate: '2026-02-10',
    })
    expect(first.created).toBe(true)
    expect(first.sharedExpenseId).toBeDefined()
    expect(first.sharedExpenseId).not.toBe(source.id)

    const occurrence = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: first.sharedExpenseId! },
      include: {
        ledger: { include: { participants: true } },
        participants: { include: { ledgerParticipant: true } },
        expense: {
          include: {
            paidByList: true,
            paidFor: true,
            items: { include: { paidFor: true } },
            itemizedRemainder: { include: { paidFor: true } },
            documents: true,
          },
        },
      },
    })
    expect(occurrence.recurringSeriesId).toBe(series.id)
    expect(occurrence.recurrenceSequence).toBe(2)
    expect(occurrence.ledgerId).not.toBe(source.ledgerId)
    expect(occurrence.expense?.documents).toHaveLength(0)
    const pendingOccurrenceParticipant = occurrence.participants.find(
      (participant) => participant.pendingFriendGroupId !== null,
    )
    expect(pendingOccurrenceParticipant).toMatchObject({
      accountId: null,
      pendingFriendGroupId: pendingFriendGroupId,
      removedAt: null,
    })
    expect(
      occurrence.participants.some(
        (participant) => participant.accountId === friend,
      ),
    ).toBe(true)
    expect(
      occurrence.participants.some(
        (participant) => participant.accountId === creator,
      ),
    ).toBe(true)

    const sourceLedgerIds = await prisma.ledgerParticipant.findMany({
      where: { ledgerId: source.ledgerId },
      select: { id: true },
    })
    const occurrenceLedgerIds = new Set(
      occurrence.ledger.participants.map((participant) => participant.id),
    )
    expect(sourceLedgerIds.some((row) => occurrenceLedgerIds.has(row.id))).toBe(
      false,
    )
    const occurrenceParticipantIds = new Set(
      occurrence.participants.map(
        (participant) => participant.ledgerParticipantId,
      ),
    )
    for (const row of occurrence.expense?.paidByList ?? []) {
      expect(occurrenceParticipantIds.has(row.ledgerParticipantId)).toBe(true)
    }
    for (const row of occurrence.expense?.paidFor ?? []) {
      expect(occurrenceParticipantIds.has(row.ledgerParticipantId)).toBe(true)
    }

    // A retry of an already delivered occurrence must not duplicate it.
    await expect(
      materializeSharedExpenseRecurrence({
        seriesId: series.id,
        sequence: 2,
        occurrenceDate: '2026-02-10',
      }),
    ).resolves.toEqual({ created: false })
    await expect(
      prisma.sharedExpense.count({ where: { recurringSeriesId: series.id } }),
    ).resolves.toBe(2)

    // Simulate a crash after linking the occurrence but before cursor advance:
    // retrying recovers the cursor rather than creating another occurrence.
    await prisma.sharedExpenseRecurringSeries.update({
      where: { id: series.id },
      data: {
        occurrencesCreated: 1,
        nextOccurrenceOrdinal: 2,
        nextOccurrenceDate: new Date('2026-02-10T00:00:00.000Z'),
      },
    })
    const recovered = await materializeSharedExpenseRecurrence({
      seriesId: series.id,
      sequence: 2,
      occurrenceDate: '2026-02-10',
    })
    expect(recovered).toMatchObject({
      created: false,
      sharedExpenseId: first.sharedExpenseId,
    })
    await expect(
      prisma.sharedExpense.count({ where: { recurringSeriesId: series.id } }),
    ).resolves.toBe(2)

    const third = await materializeSharedExpenseRecurrence({
      seriesId: series.id,
      sequence: 3,
      occurrenceDate: '2026-03-10',
    })
    expect(third.created).toBe(true)
    const completed =
      await prisma.sharedExpenseRecurringSeries.findUniqueOrThrow({
        where: { id: series.id },
      })
    expect(completed.occurrencesCreated).toBe(3)
    expect(completed.status).toBe('COMPLETED')
    await expect(
      materializeSharedExpenseRecurrence({
        seriesId: series.id,
        sequence: 4,
        occurrenceDate: '2026-04-10',
      }),
    ).resolves.toEqual({ created: false })
    await expect(
      prisma.sharedExpense.count({ where: { recurringSeriesId: series.id } }),
    ).resolves.toBe(3)
  })

  it('rolls back publication and does not link/advance when cancelled before guard', async () => {
    const source = await createSourceSharedExpense({
      dateIso: '2026-01-10',
      title: 'Cancel race source',
    })
    const configured = await setSharedExpenseRecurrence({
      sharedExpenseId: source.id,
      accountId: creator,
      config: {
        frequency: 'WEEKLY',
        interval: 1,
        end: { type: 'INDEFINITE' },
      },
    })
    const series = configured.recurrence!
    trackedSeriesIds.add(series.id)
    const expectation = await readGuardExpectation(series.id)
    const draft = await createGuardDraft()
    const requestId = randomUUID()

    await cancelSharedExpenseRecurrence({
      sharedExpenseId: source.id,
      accountId: creator,
    })

    await expect(
      createSharedExpense({
        sharedExpenseId: draft.id,
        requestId,
        expense: draftExpense(draft, {
          dateIso: expectation.occurrenceDateIso,
          title: 'Cancelled guarded occurrence',
        }),
        accountId: creator,
        recurrenceGuard:
          createSharedExpenseRecurrencePublicationGuard(expectation),
      }),
    ).rejects.toMatchObject({ reason: 'series_not_active' })

    const draftAfter = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
    })
    expect(draftAfter.expenseId).toBeNull()
    expect(draftAfter.recurringSeriesId).toBeNull()
    expect(draftAfter.recurrenceSequence).toBeNull()
    expect(
      await prisma.expense.findUnique({ where: { id: draft.id } }),
    ).toBeNull()
    expect(
      await prisma.idempotencyRequest.findUnique({
        where: {
          accountId_operation_requestId: {
            accountId: creator,
            operation: 'sharedExpenses.create',
            requestId,
          },
        },
      }),
    ).toBeNull()
    const seriesAfter =
      await prisma.sharedExpenseRecurringSeries.findUniqueOrThrow({
        where: { id: series.id },
      })
    expect(seriesAfter.occurrencesCreated).toBe(1)
    expect(seriesAfter.status).toBe('CANCELLED')
  })

  it('rolls back publication and does not link/advance when schedule edited before guard', async () => {
    const source = await createSourceSharedExpense({
      dateIso: '2026-01-10',
      title: 'Edit race source',
    })
    const configured = await setSharedExpenseRecurrence({
      sharedExpenseId: source.id,
      accountId: creator,
      config: {
        frequency: 'WEEKLY',
        interval: 1,
        end: { type: 'INDEFINITE' },
      },
    })
    const series = configured.recurrence!
    trackedSeriesIds.add(series.id)
    const staleExpectation = await readGuardExpectation(series.id)
    const draft = await createGuardDraft()
    const requestId = randomUUID()

    await setSharedExpenseRecurrence({
      sharedExpenseId: source.id,
      accountId: creator,
      config: {
        frequency: 'WEEKLY',
        interval: 2,
        end: { type: 'COUNT', count: 4 },
      },
    })

    await expect(
      createSharedExpense({
        sharedExpenseId: draft.id,
        requestId,
        expense: draftExpense(draft, {
          dateIso: staleExpectation.occurrenceDateIso,
          title: 'Edited guarded occurrence',
        }),
        accountId: creator,
        recurrenceGuard:
          createSharedExpenseRecurrencePublicationGuard(staleExpectation),
      }),
    ).rejects.toMatchObject({ reason: 'template_version_changed' })

    const draftAfter = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
    })
    expect(draftAfter.expenseId).toBeNull()
    expect(draftAfter.recurringSeriesId).toBeNull()
    expect(
      await prisma.expense.findUnique({ where: { id: draft.id } }),
    ).toBeNull()
    expect(
      await prisma.idempotencyRequest.findUnique({
        where: {
          accountId_operation_requestId: {
            accountId: creator,
            operation: 'sharedExpenses.create',
            requestId,
          },
        },
      }),
    ).toBeNull()
    const seriesAfter =
      await prisma.sharedExpenseRecurringSeries.findUniqueOrThrow({
        where: { id: series.id },
      })
    expect(seriesAfter.occurrencesCreated).toBe(1)
    expect(seriesAfter.templateVersion).toBe(
      staleExpectation.expectedTemplateVersion + 1,
    )
    expect(seriesAfter.status).toBe('ACTIVE')
  })

  it('rejects guarded publication with no prior live occurrence', async () => {
    const source = await createSourceSharedExpense({
      dateIso: '2026-01-10',
      title: 'Deleted source guard race',
    })
    const configured = await setSharedExpenseRecurrence({
      sharedExpenseId: source.id,
      accountId: creator,
      config: {
        frequency: 'WEEKLY',
        interval: 1,
        end: { type: 'INDEFINITE' },
      },
    })
    const series = configured.recurrence!
    trackedSeriesIds.add(series.id)
    const expectation = await readGuardExpectation(series.id)
    const draft = await createGuardDraft()
    const requestId = randomUUID()

    // Simulate the last linked occurrence being deleted while the series is
    // still ACTIVE (before periodic reconciliation or wired deletion helper).
    await prisma.sharedExpense.delete({ where: { id: source.id } })

    await expect(
      createSharedExpense({
        sharedExpenseId: draft.id,
        requestId,
        expense: draftExpense(draft, {
          dateIso: expectation.occurrenceDateIso,
          title: 'Deleted-source guarded occurrence',
        }),
        accountId: creator,
        recurrenceGuard:
          createSharedExpenseRecurrencePublicationGuard(expectation),
      }),
    ).rejects.toMatchObject({ reason: 'no_live_occurrence' })

    const draftAfter = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
    })
    expect(draftAfter.expenseId).toBeNull()
    expect(draftAfter.recurringSeriesId).toBeNull()
    expect(
      await prisma.expense.findUnique({ where: { id: draft.id } }),
    ).toBeNull()
    const seriesAfter =
      await prisma.sharedExpenseRecurringSeries.findUniqueOrThrow({
        where: { id: series.id },
      })
    expect(seriesAfter.occurrencesCreated).toBe(1)
    expect(seriesAfter.status).toBe('ACTIVE')
  })

  it('prevents worker materialization after deleting the last linked shared expense', async () => {
    const source = await createSourceSharedExpense({
      dateIso: '2026-01-10',
      title: 'Deleted source worker race',
    })
    const configured = await setSharedExpenseRecurrence({
      sharedExpenseId: source.id,
      accountId: creator,
      config: {
        frequency: 'WEEKLY',
        interval: 1,
        end: { type: 'INDEFINITE' },
      },
    })
    const series = configured.recurrence!
    trackedSeriesIds.add(series.id)

    await deleteSharedExpense({
      sharedExpenseId: source.id,
      accountId: creator,
    })
    const immediatelyCancelled =
      await prisma.sharedExpenseRecurringSeries.findUniqueOrThrow({
        where: { id: series.id },
      })
    expect(immediatelyCancelled.status).toBe('CANCELLED')
    await expect(
      materializeSharedExpenseRecurrence({
        seriesId: series.id,
        sequence: 2,
        occurrenceDate: '2026-01-17',
      }),
    ).resolves.toEqual({ created: false })
    await expect(
      prisma.sharedExpense.count({ where: { recurringSeriesId: series.id } }),
    ).resolves.toBe(0)
    const seriesAfter =
      await prisma.sharedExpenseRecurringSeries.findUniqueOrThrow({
        where: { id: series.id },
      })
    expect(seriesAfter.occurrencesCreated).toBe(1)
    expect(seriesAfter.status).toBe('CANCELLED')
  })

  it('deletion helper cancels only when deleting the last live occurrence', async () => {
    const singleSource = await createSourceSharedExpense({
      dateIso: '2026-01-10',
      title: 'Helper last occurrence',
    })
    const singleSeries = (
      await setSharedExpenseRecurrence({
        sharedExpenseId: singleSource.id,
        accountId: creator,
        config: {
          frequency: 'WEEKLY',
          interval: 1,
          end: { type: 'INDEFINITE' },
        },
      })
    ).recurrence!
    trackedSeriesIds.add(singleSeries.id)
    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined)
    try {
      const singleResult = await prisma.$transaction(async (tx) => {
        const res = await handleSharedExpenseRecurrenceDeletion(tx, {
          sharedExpenseId: singleSource.id,
        })
        await tx.sharedExpense.delete({ where: { id: singleSource.id } })
        return res
      })
      expect(singleResult).toEqual({
        seriesId: singleSeries.id,
        cancelled: true,
      })
      const singleAfter =
        await prisma.sharedExpenseRecurringSeries.findUniqueOrThrow({
          where: { id: singleSeries.id },
        })
      expect(singleAfter.status).toBe('CANCELLED')
      expect(
        warnSpy.mock.calls.some(
          ([line]) =>
            typeof line === 'string' &&
            line.includes('last linked occurrence') &&
            line.includes(singleSeries.id),
        ),
      ).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }

    const multiSource = await createSourceSharedExpense({
      dateIso: '2026-02-10',
      title: 'Helper remaining occurrence',
    })
    const multiSeries = (
      await setSharedExpenseRecurrence({
        sharedExpenseId: multiSource.id,
        accountId: creator,
        config: {
          frequency: 'WEEKLY',
          interval: 1,
          end: { type: 'INDEFINITE' },
        },
      })
    ).recurrence!
    trackedSeriesIds.add(multiSeries.id)
    const materialized = await materializeSharedExpenseRecurrence({
      seriesId: multiSeries.id,
      sequence: 2,
      occurrenceDate: '2026-02-17',
    })
    expect(materialized.created).toBe(true)
    const multiResult = await prisma.$transaction(async (tx) => {
      const res = await handleSharedExpenseRecurrenceDeletion(tx, {
        sharedExpenseId: multiSource.id,
      })
      await tx.sharedExpense.delete({ where: { id: multiSource.id } })
      return res
    })
    expect(multiResult).toEqual({
      seriesId: multiSeries.id,
      cancelled: false,
    })
    const multiAfter =
      await prisma.sharedExpenseRecurringSeries.findUniqueOrThrow({
        where: { id: multiSeries.id },
      })
    expect(multiAfter.status).toBe('ACTIVE')
    await expect(
      prisma.sharedExpense.count({
        where: { recurringSeriesId: multiSeries.id },
      }),
    ).resolves.toBe(1)
  })

  it('reconciliation cancels and warns for live series with no source or erased creator', async () => {
    const noSource = await createSourceSharedExpense({
      dateIso: '2030-01-10',
      title: 'Stranded no source',
    })
    const noSourceSeries = (
      await setSharedExpenseRecurrence({
        sharedExpenseId: noSource.id,
        accountId: creator,
        config: {
          frequency: 'WEEKLY',
          interval: 1,
          end: { type: 'INDEFINITE' },
        },
      })
    ).recurrence!
    trackedSeriesIds.add(noSourceSeries.id)
    // Simulate a legacy preexisting stranded series: disconnect its source
    // occurrence so normal deletion cannot cancel the series early, then
    // delete the occurrence and let reconciliation handle the stranded row.
    await prisma.sharedExpense.update({
      where: { id: noSource.id },
      data: { recurringSeriesId: null, recurrenceSequence: null },
    })
    await deleteSharedExpense({
      sharedExpenseId: noSource.id,
      accountId: creator,
    })
    await expect(
      prisma.sharedExpenseRecurringSeries.findUniqueOrThrow({
        where: { id: noSourceSeries.id },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: 'ACTIVE' })

    const noCreatorSource = await createSourceSharedExpense({
      dateIso: '2030-02-10',
      title: 'Stranded no creator',
    })
    const noCreatorSeries = (
      await setSharedExpenseRecurrence({
        sharedExpenseId: noCreatorSource.id,
        accountId: creator,
        config: {
          frequency: 'WEEKLY',
          interval: 1,
          end: { type: 'INDEFINITE' },
        },
      })
    ).recurrence!
    trackedSeriesIds.add(noCreatorSeries.id)
    await prisma.sharedExpenseRecurringSeries.update({
      where: { id: noCreatorSeries.id },
      data: { creatorAccountId: null },
    })

    const warnings: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args) => {
      if (typeof args[0] === 'string') warnings.push(args[0])
    })
    try {
      const boss = { send: vi.fn(async () => null) } as never
      await reconcileDueSharedExpenseRecurrences(boss)

      const cancelled = await prisma.sharedExpenseRecurringSeries.findMany({
        where: { id: { in: [noSourceSeries.id, noCreatorSeries.id] } },
      })
      expect(cancelled.every((row) => row.status === 'CANCELLED')).toBe(true)
      const parsedWarnings = warnings.flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, unknown>]
        } catch {
          return []
        }
      })
      expect(parsedWarnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            seriesId: noSourceSeries.id,
            reason: 'no_occurrences',
          }),
          expect.objectContaining({
            seriesId: noCreatorSeries.id,
            reason: 'creator_missing',
          }),
        ]),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })
})
