// organize-imports-ignore: test/mocks must register the Prisma mock first.
import '../../../../test/mocks'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaMock } from '../../../../test/state'

const mocks = vi.hoisted(() => ({
  startSharedExpenseDraft: vi.fn(),
  createSharedExpense: vi.fn(),
  sendJob: vi.fn(),
}))

vi.mock('../mutations', () => ({
  startSharedExpenseDraft: mocks.startSharedExpenseDraft,
  createSharedExpense: mocks.createSharedExpense,
}))

vi.mock(import('@spliit/jobs'), async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, sendJob: mocks.sendJob }
})

import { SharedExpenseRecurrencePublicationSkippedError } from './guard'
import { materializeSharedExpenseRecurrence } from './materialize'

const date = (value: string) => new Date(`${value}T00:00:00.000Z`)

const template = {
  currency: { currency: '$', currencyCode: 'USD' },
  friendGroupIds: ['fg-1'],
  title: 'Dinner',
  categoryId: 'general',
  amount: 1200,
  conversionSource: 'EXCHANGE',
  originalCurrency: 'EUR',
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
    template,
    templateVersion: 1,
    version: 1,
    createdAt: date('2026-01-03'),
    updatedAt: date('2026-01-03'),
    ...overrides,
  }
}

function draft() {
  return {
    id: 'draft-1',
    ledgerId: 'ledger-new',
    currency: '$',
    currencyCode: 'USD',
    participants: [
      {
        id: 'lp-new-self',
        accountId: 'me',
        name: 'Me',
        image: null,
        pending: false,
      },
      {
        id: 'lp-new-friend',
        accountId: 'friend-1',
        name: 'Sam',
        image: null,
        pending: false,
      },
    ],
  }
}

const boss = {} as never

describe('materializeSharedExpenseRecurrence', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    const snapshot = series()
    prismaMock.sharedExpenseRecurringSeries.findUnique.mockResolvedValue(
      snapshot as never,
    )
    prismaMock.sharedExpenseRecurringSeries.update.mockResolvedValue({
      ...snapshot,
      occurrencesCreated: 2,
      nextOccurrenceOrdinal: 3,
      nextOccurrenceDate: date('2026-01-17'),
    } as never)
    prismaMock.sharedExpense.findUnique.mockImplementation(
      async (args: { where?: Record<string, unknown> }) => {
        if (args.where?.id === 'draft-1') {
          return {
            id: 'draft-1',
            expenseId: 'draft-1',
            createdByAccountId: 'me',
            recurringSeriesId: null,
            recurrenceSequence: null,
          } as never
        }
        return null as never
      },
    )
    prismaMock.sharedExpense.update.mockResolvedValue({} as never)
    prismaMock.sharedExpense.count.mockResolvedValue(1)
    mocks.startSharedExpenseDraft.mockResolvedValue(draft())
    mocks.createSharedExpense.mockImplementation(
      async (args: {
        sharedExpenseId: string
        accountId: string
        recurrenceGuard?: (context: {
          tx: typeof prismaMock
          sharedExpenseId: string
          expenseId: string
          accountId: string
        }) => Promise<void>
      }) => {
        if (args.recurrenceGuard) {
          await args.recurrenceGuard({
            tx: prismaMock,
            sharedExpenseId: args.sharedExpenseId,
            expenseId: 'draft-1',
            accountId: args.accountId,
          })
        }
        return { expenseId: 'draft-1', version: 1 }
      },
    )
    mocks.sendJob.mockResolvedValue('job-1')
  })

  it('creates a fresh occurrence draft and canonical expense with remapped participants', async () => {
    const result = await materializeSharedExpenseRecurrence(
      {
        seriesId: 'series-1',
        sequence: 2,
        occurrenceDate: '2026-01-10',
      },
      boss,
    )

    expect(result).toEqual({
      created: true,
      sharedExpenseId: 'draft-1',
      expenseId: 'draft-1',
      seriesId: 'series-1',
      sequence: 2,
    })
    expect(mocks.startSharedExpenseDraft).toHaveBeenCalledWith({
      requestId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      friendGroupIds: ['fg-1'],
      currencyCode: 'USD',
      accountId: 'me',
    })
    expect(mocks.createSharedExpense).toHaveBeenCalledWith(
      expect.objectContaining({
        sharedExpenseId: 'draft-1',
        recurrenceGuard: expect.any(Function),
        requestId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
        accountId: 'me',
        expense: expect.objectContaining({
          expenseDate: new Date('2026-01-10T15:00:00.000Z'),
          expenseTimeZone: 'UTC',
          amount: 1200,
          conversion: { type: 'exchange', currency: 'EUR' },
          documents: [],
          recurrence: null,
          recurrenceRule: 'NONE',
          paidByList: [{ participant: 'lp-new-self', shares: 1200 }],
          paidFor: [
            { participant: 'lp-new-self', shares: 1 },
            { participant: 'lp-new-friend', shares: 1 },
          ],
        }),
      }),
    )
    const createInput = mocks.createSharedExpense.mock.calls[0]?.[0] as {
      requestId: string
      expense: { paidFor: Array<{ participant: string }> }
    }
    const draftInput = mocks.startSharedExpenseDraft.mock.calls[0]?.[0] as {
      requestId: string
    }
    expect(createInput.requestId).not.toBe(draftInput.requestId)
    expect(
      createInput.expense.paidFor.map((row) => row.participant),
    ).not.toContain('self')
    expect(prismaMock.sharedExpense.update).toHaveBeenCalledWith({
      where: { id: 'draft-1' },
      data: {
        expenseId: 'draft-1',
        recurringSeriesId: 'series-1',
        recurrenceSequence: 2,
      },
    })
    expect(prismaMock.sharedExpenseRecurringSeries.update).toHaveBeenCalledWith(
      {
        where: { id: 'series-1' },
        data: expect.objectContaining({
          occurrencesCreated: 2,
          nextOccurrenceOrdinal: 3,
          nextOccurrenceDate: date('2026-01-17'),
          status: 'ACTIVE',
          version: { increment: 1 },
          templateVersion: { increment: 1 },
        }),
      },
    )
    expect(mocks.sendJob).toHaveBeenCalledWith(
      boss,
      'shared-expense-recurrence.materialize',
      {
        seriesId: 'series-1',
        sequence: 3,
        occurrenceDate: '2026-01-17',
      },
      expect.objectContaining({
        singletonKey: 'shared-expense-recurrence:series-1:3:2026-01-17',
      }),
    )
  })

  it('recovers an existing linked occurrence without replaying external creates', async () => {
    prismaMock.sharedExpense.findUnique.mockResolvedValue({
      id: 'existing-occurrence',
      expenseId: 'existing-expense',
    } as never)
    vi.mocked(mocks.createSharedExpense).mockClear()

    const result = await materializeSharedExpenseRecurrence(
      {
        seriesId: 'series-1',
        sequence: 2,
        occurrenceDate: '2026-01-10',
      },
      boss,
    )

    expect(result).toEqual({
      created: false,
      sharedExpenseId: 'existing-occurrence',
      expenseId: 'existing-expense',
      seriesId: 'series-1',
      sequence: 2,
    })
    expect(mocks.startSharedExpenseDraft).not.toHaveBeenCalled()
    expect(mocks.createSharedExpense).not.toHaveBeenCalled()
    expect(prismaMock.sharedExpenseRecurringSeries.update).toHaveBeenCalled()
  })

  it('does nothing when the series cursor does not match the payload', async () => {
    await expect(
      materializeSharedExpenseRecurrence(
        {
          seriesId: 'series-1',
          sequence: 3,
          occurrenceDate: '2026-01-10',
        },
        boss,
      ),
    ).resolves.toEqual({ created: false })
    expect(mocks.startSharedExpenseDraft).not.toHaveBeenCalled()
    expect(mocks.createSharedExpense).not.toHaveBeenCalled()
    expect(
      prismaMock.sharedExpenseRecurringSeries.update,
    ).not.toHaveBeenCalled()
  })

  it('does nothing for paused series', async () => {
    prismaMock.sharedExpenseRecurringSeries.findUnique.mockResolvedValue(
      series({ status: 'PAUSED' }) as never,
    )
    await expect(
      materializeSharedExpenseRecurrence(
        {
          seriesId: 'series-1',
          sequence: 2,
          occurrenceDate: '2026-01-10',
        },
        boss,
      ),
    ).resolves.toEqual({ created: false })
    expect(mocks.startSharedExpenseDraft).not.toHaveBeenCalled()
  })

  it('keeps an idempotent create replay without deleting the successful occurrence', async () => {
    mocks.createSharedExpense.mockResolvedValueOnce({
      expenseId: 'draft-1',
      version: 1,
    })

    const result = await materializeSharedExpenseRecurrence(
      {
        seriesId: 'series-1',
        sequence: 2,
        occurrenceDate: '2026-01-10',
      },
      boss,
    )

    expect(result).toEqual({
      created: true,
      sharedExpenseId: 'draft-1',
      expenseId: 'draft-1',
      seriesId: 'series-1',
      sequence: 2,
    })
    expect(prismaMock.sharedExpense.update).not.toHaveBeenCalled()
    expect(prismaMock.sharedExpense.delete).not.toHaveBeenCalled()
    expect(prismaMock.sharedExpense.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.expense.delete).not.toHaveBeenCalled()
    expect(prismaMock.expense.deleteMany).not.toHaveBeenCalled()
    expect(
      prismaMock.sharedExpenseRecurringSeries.update,
    ).not.toHaveBeenCalled()
  })

  it('returns not created when the publication guard skips inside create', async () => {
    mocks.createSharedExpense.mockRejectedValueOnce(
      new SharedExpenseRecurrencePublicationSkippedError('series_not_active'),
    )

    await expect(
      materializeSharedExpenseRecurrence(
        {
          seriesId: 'series-1',
          sequence: 2,
          occurrenceDate: '2026-01-10',
        },
        boss,
      ),
    ).resolves.toEqual({
      created: false,
      seriesId: 'series-1',
      sequence: 2,
    })
    expect(
      prismaMock.sharedExpenseRecurringSeries.update,
    ).not.toHaveBeenCalled()
    expect(prismaMock.sharedExpense.delete).not.toHaveBeenCalled()
  })

  it('rejects a fresh draft whose currency drifted from the template', async () => {
    mocks.startSharedExpenseDraft.mockResolvedValue({
      ...draft(),
      currency: '€',
      currencyCode: 'EUR',
    })

    await expect(
      materializeSharedExpenseRecurrence(
        {
          seriesId: 'series-1',
          sequence: 2,
          occurrenceDate: '2026-01-10',
        },
        boss,
      ),
    ).rejects.toThrow(/currency changed/)
    expect(mocks.createSharedExpense).not.toHaveBeenCalled()
    expect(prismaMock.sharedExpense.update).not.toHaveBeenCalled()
  })
})
