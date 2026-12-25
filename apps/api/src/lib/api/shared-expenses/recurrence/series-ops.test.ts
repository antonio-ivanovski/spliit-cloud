// organize-imports-ignore: test/mocks must register the Prisma mock first.
import '../../../../test/mocks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaMock } from '../../../../test/state'

const mocks = vi.hoisted(() => ({ sendJob: vi.fn() }))

vi.mock(import('@spliit/jobs'), async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, sendJob: mocks.sendJob }
})

import {
  cancelSharedExpenseRecurrence,
  getSharedExpenseRecurrence,
  pauseSharedExpenseRecurrence,
  reconcileDueSharedExpenseRecurrences,
  resumeSharedExpenseRecurrence,
  setSharedExpenseRecurrence,
} from './series-ops'

const date = (value: string) => new Date(`${value}T00:00:00.000Z`)

const sourceData = {
  id: 'shared-1',
  ledgerId: 'ledger-1',
  expenseId: 'shared-1',
  createdByAccountId: 'me',
  recurringSeriesId: null,
  recurrenceSequence: null,
  ledger: { id: 'ledger-1', currency: '$', currencyCode: 'USD' },
  expense: {
    id: 'shared-1',
    title: 'Dinner',
    categoryId: 'general',
    amount: 1200,
    originalAmount: null,
    originalCurrency: null,
    conversionRate: null,
    conversionSource: null,
    paidBySplitMode: 'BY_AMOUNT',
    splitMode: 'EVENLY',
    notes: null,
    expenseDate: new Date('2026-01-10T15:00:00.000Z'),
    expenseTimeZone: 'UTC',
    paidByList: [{ ledgerParticipantId: 'lp-self', shares: 1200 }],
    paidFor: [
      { ledgerParticipantId: 'lp-self', shares: 1 },
      { ledgerParticipantId: 'lp-friend', shares: 1 },
    ],
    items: [],
    itemizedRemainder: null,
  },
  participants: [
    {
      id: 'sp-self',
      ledgerParticipantId: 'lp-self',
      accountId: 'me',
      pendingFriendGroupId: null,
      removedAt: null,
      createdAt: new Date('2026-01-10T00:00:00Z'),
    },
    {
      id: 'sp-friend',
      ledgerParticipantId: 'lp-friend',
      accountId: null,
      pendingFriendGroupId: 'fg-1',
      removedAt: null,
      createdAt: new Date('2026-01-10T00:00:01Z'),
    },
  ],
}

function series(overrides: Record<string, unknown> = {}) {
  return {
    id: 'series-1',
    creatorAccountId: 'me',
    timeZone: 'UTC',
    anchorTimeMinutes: 15 * 60,
    frequency: 'WEEKLY',
    interval: 1,
    anchorDate: date('2026-01-03'),
    anchorSequence: 1,
    nextOccurrenceDate: date('2026-01-10'),
    nextOccurrenceOrdinal: 2,
    endType: 'INDEFINITE',
    occurrenceLimit: null,
    endDate: null,
    occurrencesCreated: 1,
    status: 'ACTIVE',
    template: {
      currency: { currency: '$', currencyCode: 'USD' },
      friendGroupIds: ['fg-1'],
      title: 'Dinner',
      categoryId: 'general',
      amount: 1200,
      conversionSource: null,
      originalCurrency: null,
      conversionRate: null,
      exactAmount: null,
      isMultiPayer: false,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: 'self', shares: 1200 }],
      paidFor: [
        { participant: 'self', shares: 1 },
        { participant: 'friend:fg-1', shares: 1 },
      ],
      splitMode: 'EVENLY',
      notes: null,
      items: [],
      itemizedRemainder: null,
    },
    templateVersion: 1,
    version: 1,
    createdAt: date('2026-01-03'),
    updatedAt: date('2026-01-03'),
    ...overrides,
  }
}

function setupControl(seriesOverrides: Record<string, unknown> = {}) {
  prismaMock.sharedExpense.findUnique.mockResolvedValue({
    id: 'shared-1',
    ledgerId: 'ledger-1',
    expenseId: 'shared-1',
    createdByAccountId: 'me',
    recurringSeriesId: 'series-1',
    recurrenceSequence: 1,
    ledger: { id: 'ledger-1', currency: '$', currencyCode: 'USD' },
    participants: [],
  } as never)
  prismaMock.sharedExpenseParticipant.findFirst.mockResolvedValue({
    id: 'sp-self',
    ledgerParticipantId: 'lp-self',
  } as never)
  const base = series(seriesOverrides)
  prismaMock.sharedExpenseRecurringSeries.findUnique.mockResolvedValue(
    base as never,
  )
  prismaMock.sharedExpenseRecurringSeries.update.mockImplementation(
    async (args: { data: Record<string, unknown> }) =>
      ({
        ...base,
        ...args.data,
        version: base.version + 1,
        templateVersion: base.templateVersion + 1,
      }) as never,
  )
  return base
}

const boss = {} as never

describe('shared expense recurrence controls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.sendJob.mockResolvedValue('job-1')
    prismaMock.sharedExpense.update.mockResolvedValue({} as never)
    prismaMock.sharedExpenseRecurringSeries.create.mockImplementation(
      async (args: { data: Record<string, unknown> }) =>
        ({
          ...args.data,
          anchorSequence: 1,
          version: 1,
          templateVersion: 1,
          occurrencesCreated: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
        }) as never,
    )
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns the schedule with creator-only management flags', async () => {
    prismaMock.sharedExpense.findUnique.mockResolvedValue({
      id: 'shared-1',
      expenseId: 'shared-1',
      createdByAccountId: 'me',
      recurringSeriesId: 'series-1',
    } as never)
    prismaMock.sharedExpenseParticipant.findFirst.mockResolvedValue({
      id: 'sp-self',
      ledgerParticipantId: 'lp-self',
    } as never)
    prismaMock.sharedExpenseRecurringSeries.findUnique.mockResolvedValue(
      series() as never,
    )

    await expect(
      getSharedExpenseRecurrence({
        sharedExpenseId: 'shared-1',
        accountId: 'other',
      }),
    ).resolves.toMatchObject({
      sharedExpenseId: 'shared-1',
      canManage: false,
      recurrence: {
        id: 'series-1',
        canManage: false,
        canPause: false,
        canResume: false,
        canCancel: false,
      },
    })

    await expect(
      getSharedExpenseRecurrence({
        sharedExpenseId: 'shared-1',
        accountId: 'me',
      }),
    ).resolves.toMatchObject({
      canManage: true,
      recurrence: {
        canManage: true,
        canPause: true,
        canCancel: true,
      },
    })
  })

  it('creates a schedule anchored on the saved expense and enqueues the next occurrence', async () => {
    prismaMock.sharedExpense.findUnique.mockResolvedValue(sourceData as never)
    prismaMock.sharedExpenseParticipant.findFirst.mockResolvedValue({
      id: 'sp-self',
      ledgerParticipantId: 'lp-self',
    } as never)
    prismaMock.sharedExpenseRecurringSeries.findUnique.mockResolvedValue({
      timeZone: 'UTC',
      anchorTimeMinutes: 15 * 60,
    } as never)

    const result = await setSharedExpenseRecurrence({
      sharedExpenseId: 'shared-1',
      accountId: 'me',
      boss,
      config: {
        frequency: 'MONTHLY',
        interval: 1,
        end: { type: 'COUNT', count: 3 },
      },
    })

    expect(result.canManage).toBe(true)
    expect(result.recurrence).toMatchObject({
      status: 'ACTIVE',
      config: {
        frequency: 'MONTHLY',
        interval: 1,
        end: { type: 'COUNT', count: 3 },
      },
      anchorDate: date('2026-01-10'),
      nextOccurrenceDate: date('2026-02-10'),
      nextOccurrenceOrdinal: 2,
      canManage: true,
      canPause: true,
      canResume: false,
      canCancel: true,
    })
    const createdData =
      prismaMock.sharedExpenseRecurringSeries.create.mock.calls[0]?.[0]?.data
    expect(createdData).toMatchObject({
      creatorAccountId: 'me',
      timeZone: 'UTC',
      anchorTimeMinutes: 15 * 60,
      anchorDate: date('2026-01-10'),
      frequency: 'MONTHLY',
      interval: 1,
      nextOccurrenceDate: date('2026-02-10'),
      nextOccurrenceOrdinal: 2,
      endType: 'COUNT',
      occurrenceLimit: 3,
      occurrencesCreated: 1,
      status: 'ACTIVE',
    })
    expect(prismaMock.sharedExpense.update).toHaveBeenCalledWith({
      where: { id: 'shared-1' },
      data: {
        recurringSeriesId: createdData?.id,
        recurrenceSequence: 1,
      },
    })
    expect(mocks.sendJob).toHaveBeenCalledWith(
      boss,
      'shared-expense-recurrence.materialize',
      {
        seriesId: createdData?.id,
        sequence: 2,
        occurrenceDate: '2026-02-10',
      },
      expect.objectContaining({
        singletonKey: `shared-expense-recurrence:${createdData?.id}:2:2026-02-10`,
      }),
    )
  })

  it('rejects schedule setup and cancellation from anyone but the creator', async () => {
    prismaMock.sharedExpense.findUnique.mockResolvedValue(sourceData as never)
    prismaMock.sharedExpenseParticipant.findFirst.mockResolvedValue({
      id: 'sp-self',
      ledgerParticipantId: 'lp-self',
    } as never)

    await expect(
      setSharedExpenseRecurrence({
        sharedExpenseId: 'shared-1',
        accountId: 'other',
        boss,
        config: {
          frequency: 'WEEKLY',
          interval: 1,
          end: { type: 'INDEFINITE' },
        },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(
      prismaMock.sharedExpenseRecurringSeries.create,
    ).not.toHaveBeenCalled()

    setupControl()
    await expect(
      pauseSharedExpenseRecurrence({
        sharedExpenseId: 'shared-1',
        accountId: 'other',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      cancelSharedExpenseRecurrence({
        sharedExpenseId: 'shared-1',
        accountId: 'other',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(
      prismaMock.sharedExpenseRecurringSeries.update,
    ).not.toHaveBeenCalled()
  })

  it('pauses, resumes past-due occurrences without catching up, and cancels schedule', async () => {
    setupControl()
    const paused = await pauseSharedExpenseRecurrence({
      sharedExpenseId: 'shared-1',
      accountId: 'me',
    })
    expect(paused.recurrence).toMatchObject({
      status: 'PAUSED',
      canPause: false,
      canResume: true,
      canCancel: true,
    })

    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-20T12:00:00.000Z'))
    setupControl({ status: 'PAUSED' })
    const resumed = await resumeSharedExpenseRecurrence({
      sharedExpenseId: 'shared-1',
      accountId: 'me',
      boss,
    })
    expect(resumed.recurrence).toMatchObject({
      status: 'ACTIVE',
      nextOccurrenceDate: date('2026-01-24'),
      nextOccurrenceOrdinal: 4,
    })
    expect(prismaMock.sharedExpenseRecurringSeries.update).toHaveBeenCalledWith(
      {
        where: { id: 'series-1' },
        data: expect.objectContaining({
          status: 'ACTIVE',
          nextOccurrenceDate: date('2026-01-24'),
          nextOccurrenceOrdinal: 4,
        }),
      },
    )
    expect(mocks.sendJob).toHaveBeenCalledWith(
      boss,
      'shared-expense-recurrence.materialize',
      {
        seriesId: 'series-1',
        sequence: 2,
        occurrenceDate: '2026-01-24',
      },
      expect.anything(),
    )

    setupControl({ status: 'PAUSED' })
    const cancelled = await cancelSharedExpenseRecurrence({
      sharedExpenseId: 'shared-1',
      accountId: 'me',
    })
    expect(cancelled.recurrence).toMatchObject({
      status: 'CANCELLED',
      canPause: false,
      canResume: false,
      canCancel: false,
    })

    setupControl({ status: 'CANCELLED' })
    prismaMock.sharedExpenseRecurringSeries.update.mockClear()
    const cancelledAgain = await cancelSharedExpenseRecurrence({
      sharedExpenseId: 'shared-1',
      accountId: 'me',
    })
    expect(cancelledAgain.recurrence?.status).toBe('CANCELLED')
    expect(
      prismaMock.sharedExpenseRecurringSeries.update,
    ).not.toHaveBeenCalled()
  })

  it('reconciles only shared-expense recurrence rows and enqueues due occurrences', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-12T16:00:00.000Z'))
    prismaMock.sharedExpenseRecurringSeries.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 'series-1',
          occurrencesCreated: 1,
          nextOccurrenceDate: date('2026-01-10'),
          timeZone: 'UTC',
          anchorTimeMinutes: 15 * 60,
        },
      ] as never)

    await expect(reconcileDueSharedExpenseRecurrences(boss)).resolves.toBe(1)

    expect(
      prismaMock.sharedExpenseRecurringSeries.findMany,
    ).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'ACTIVE',
          nextOccurrenceDate: expect.anything(),
        }),
      }),
    )
    expect(prismaMock.recurringExpenseSeries.findMany).not.toHaveBeenCalled()
    expect(mocks.sendJob).toHaveBeenCalledWith(
      boss,
      'shared-expense-recurrence.materialize',
      {
        seriesId: 'series-1',
        sequence: 2,
        occurrenceDate: '2026-01-10',
      },
      expect.objectContaining({
        singletonKey: 'shared-expense-recurrence:series-1:2:2026-01-10',
      }),
    )
  })
})
