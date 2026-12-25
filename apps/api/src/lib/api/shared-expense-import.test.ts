import { TRPCError } from '@trpc/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listShareableFriends: vi.fn(),
  startSharedExpenseDraft: vi.fn(),
  createSharedExpense: vi.fn(),
}))

vi.mock('./shared-expenses', () => ({
  listShareableFriends: mocks.listShareableFriends,
  startSharedExpenseDraft: mocks.startSharedExpenseDraft,
  createSharedExpense: mocks.createSharedExpense,
}))

import '../../test/mocks'
import { prismaMock } from '../../test/state'
import {
  deriveSharedExpenseImportRowRequestId,
  findSharedExpenseImportDuplicates,
  importSharedExpenses,
  prepareSharedExpenseImport,
  sharedExpenseImportKey,
  SharedExpenseImportDuplicateError,
  type SharedExpenseImportParticipantMapping,
  type SharedExpenseImportRowInput,
} from './shared-expense-import'

const friends = [
  {
    friendGroupId: 'fg-bob',
    accountId: 'bob',
    name: 'Bob',
    image: null,
    currency: '$',
    currencyCode: 'USD',
    pending: false,
  },
  {
    friendGroupId: 'fg-pending',
    accountId: null,
    name: 'Cara',
    image: null,
    currency: '$',
    currencyCode: 'USD',
    pending: true,
  },
  {
    friendGroupId: 'fg-eur',
    accountId: 'dan',
    name: 'Dan',
    image: null,
    currency: '€',
    currencyCode: 'EUR',
    pending: false,
  },
]

const participants: SharedExpenseImportParticipantMapping[] = [
  {
    sourceParticipantId: 'p-self',
    sourceName: 'Me',
    mode: 'SELF',
  },
  {
    sourceParticipantId: 'p-bob',
    sourceName: 'Bob',
    mode: 'FRIEND',
    friendGroupId: 'fg-bob',
  },
  {
    sourceParticipantId: 'p-cara',
    sourceName: 'Cara',
    mode: 'FRIEND',
    friendGroupId: 'fg-pending',
  },
  {
    sourceParticipantId: 'p-dan',
    sourceName: 'Dan',
    mode: 'FRIEND',
    friendGroupId: 'fg-eur',
  },
]

function makeRow(
  overrides: Partial<SharedExpenseImportRowInput> = {},
): SharedExpenseImportRowInput {
  return {
    rowId: 'row-1',
    rowNumber: 1,
    source: {
      baseFingerprint: 'a'.repeat(64),
      originFingerprint: 'b'.repeat(64),
    },
    title: 'Dinner',
    expenseDate: '2026-05-01',
    amount: 3000,
    currency: 'USD',
    category: 'general',
    splitMode: 'BY_AMOUNT',
    paidBySplitMode: 'BY_AMOUNT',
    paidBy: [{ sourceParticipantId: 'p-bob', shares: 3000 }],
    paidFor: [
      { sourceParticipantId: 'p-bob', shares: 1500 },
      { sourceParticipantId: 'p-self', shares: 1500 },
    ],
    ...overrides,
  }
}

function prepareArgs(
  overrides: {
    participants?: SharedExpenseImportParticipantMapping[]
    rows?: SharedExpenseImportRowInput[]
  } = {},
) {
  return {
    accountId: 'me',
    participants: overrides.participants ?? participants,
    rows: overrides.rows ?? [makeRow()],
    friends,
  }
}

describe('prepareSharedExpenseImport', () => {
  it('maps mixed active and pending friends onto a multi-friend shared row', () => {
    const prepared = prepareSharedExpenseImport(
      prepareArgs({
        rows: [
          makeRow({
            paidFor: [
              { sourceParticipantId: 'p-bob', shares: 1000 },
              { sourceParticipantId: 'p-cara', shares: 1000 },
              { sourceParticipantId: 'p-self', shares: 1000 },
            ],
          }),
        ],
      }),
    )
    const row = prepared.rows[0]!
    expect(row.friendGroupIds).toEqual(['fg-bob', 'fg-pending'])
    expect(row.ledgerCurrency).toEqual({ currency: '$', currencyCode: 'USD' })
    expect(row.expenseDate.toISOString()).toBe('2026-05-01T12:00:00.000Z')
    expect(row.expenseTimeZone).toBe('UTC')
    expect(row.involvedFriendIdentityKeys).toEqual([
      'account:bob',
      'pending:fg-pending',
    ])
    expect(row.paidFor).toHaveLength(3)
  })

  it('prefers the original supported currency with mixed-currency friends', () => {
    const prepared = prepareSharedExpenseImport(
      prepareArgs({
        rows: [
          makeRow({
            currency: 'EUR',
            paidBy: [{ sourceParticipantId: 'p-dan', shares: 3000 }],
            paidFor: [
              { sourceParticipantId: 'p-bob', shares: 1500 },
              { sourceParticipantId: 'p-dan', shares: 1500 },
            ],
          }),
        ],
      }),
    )
    expect(prepared.rows[0]?.ledgerCurrency).toEqual({
      currency: '€',
      currencyCode: 'EUR',
    })
    expect(prepared.rows[0]?.friendGroupIds).toEqual(['fg-eur', 'fg-bob'])
  })

  it('keeps an original supported currency even when friends use another currency', () => {
    const prepared = prepareSharedExpenseImport(
      prepareArgs({
        rows: [makeRow({ currency: 'EUR' })],
      }),
    )
    expect(prepared.rows[0]?.ledgerCurrency).toEqual({
      currency: '€',
      currencyCode: 'EUR',
    })
    expect(prepared.rows[0]?.friendGroupIds).toEqual(['fg-bob'])
  })

  it('accepts signed refund rows with a negative payer share and income category', () => {
    const prepared = prepareSharedExpenseImport(
      prepareArgs({
        rows: [
          makeRow({
            title: 'Refund',
            amount: -6000,
            category: 'income',
            splitMode: 'EVENLY',
            paidBySplitMode: 'BY_AMOUNT',
            paidBy: [{ sourceParticipantId: 'p-bob', shares: -6000 }],
            paidFor: [
              { sourceParticipantId: 'p-bob', shares: 1 },
              { sourceParticipantId: 'p-self', shares: 1 },
            ],
          }),
        ],
      }),
    )
    expect(prepared.rows[0]?.row.amount).toBe(-6000)
    expect(prepared.rows[0]?.paidBy[0]?.shares).toBe(-6000)
  })

  it('validates amounts, dates, currencies, categories, and splits', () => {
    const cases: Array<{
      name: string
      row: SharedExpenseImportRowInput
      message: RegExp
    }> = [
      {
        name: 'zero amount',
        row: makeRow({
          amount: 0,
          paidBy: [{ sourceParticipantId: 'p-bob', shares: 0 }],
          paidFor: [{ sourceParticipantId: 'p-bob', shares: 0 }],
        }),
        message: /non-zero amount/,
      },
      {
        name: 'invalid calendar date',
        row: makeRow({ expenseDate: '2026-02-31' }),
        message: /Invalid expense date/,
      },
      {
        name: 'unsupported currency',
        row: makeRow({
          currency: 'ZZZ',
          paidBy: [{ sourceParticipantId: 'p-bob', shares: 3000 }],
        }),
        message: /is not supported/,
      },
      {
        name: 'settlement category',
        row: makeRow({ category: 'settlement' }),
        message: /Settlement expenses/,
      },
      {
        name: 'amount split mismatch',
        row: makeRow({
          paidFor: [{ sourceParticipantId: 'p-bob', shares: 2999 }],
        }),
        message: /add up to the expense amount/,
      },
      {
        name: 'percentage split mismatch',
        row: makeRow({
          splitMode: 'BY_PERCENTAGE',
          paidFor: [
            { sourceParticipantId: 'p-bob', shares: 5000 },
            { sourceParticipantId: 'p-self', shares: 4999 },
          ],
        }),
        message: /100%/,
      },
      {
        name: 'invalid share weight',
        row: makeRow({
          splitMode: 'BY_SHARES',
          paidFor: [{ sourceParticipantId: 'p-bob', shares: 0 }],
        }),
        message: /paidFor shares/,
      },
      {
        name: 'missing mapping',
        row: makeRow({
          paidFor: [{ sourceParticipantId: 'p-unknown', shares: 3000 }],
        }),
        message: /Missing participant mapping/,
      },
      {
        name: 'no friend on row',
        row: makeRow({
          paidBy: [{ sourceParticipantId: 'p-self', shares: 3000 }],
          paidFor: [{ sourceParticipantId: 'p-self', shares: 3000 }],
        }),
        message: /at least one friend/,
      },
      {
        name: 'short title',
        row: makeRow({ title: 'A' }),
        message: /at least two characters/,
      },
    ]
    for (const testCase of cases) {
      expect(() =>
        prepareSharedExpenseImport(prepareArgs({ rows: [testCase.row] })),
      ).toThrowError(testCase.message)
    }
  })

  it('rejects conflicting or unknown participant mappings', () => {
    expect(() =>
      prepareSharedExpenseImport(
        prepareArgs({
          participants: [
            ...participants,
            {
              sourceParticipantId: 'p-other',
              sourceName: 'Other',
              mode: 'FRIEND',
              friendGroupId: 'fg-bob',
            },
          ],
        }),
      ),
    ).toThrowError(/same friend ledger/)

    expect(() =>
      prepareSharedExpenseImport(
        prepareArgs({
          participants: [
            ...participants,
            {
              sourceParticipantId: 'p-other-self',
              sourceName: 'Me again',
              mode: 'SELF',
            },
          ],
        }),
      ),
    ).toThrowError(/Only one source participant/)

    expect(() =>
      prepareSharedExpenseImport(
        prepareArgs({
          participants: participants.map((participant) =>
            participant.sourceParticipantId === 'p-bob'
              ? {
                  sourceParticipantId: 'p-bob',
                  sourceName: 'Bob',
                  mode: 'FRIEND' as const,
                  friendGroupId: 'fg-missing',
                }
              : participant,
          ),
        }),
      ),
    ).toThrowError(/active or pending friend ledger/)

    expect(() =>
      prepareSharedExpenseImport(
        prepareArgs({
          participants: participants.filter(
            (participant) => participant.sourceParticipantId !== 'p-bob',
          ),
        }),
      ),
    ).toThrowError(/Missing participant mapping/)
  })

  it('throws a row-scoped BAD_REQUEST TRPCError', () => {
    try {
      prepareSharedExpenseImport(
        prepareArgs({ rows: [makeRow({ rowNumber: 4, amount: 0 })] }),
      )
      throw new Error('expected failure')
    } catch (error) {
      expect(error).toBeInstanceOf(TRPCError)
      expect((error as TRPCError).code).toBe('BAD_REQUEST')
      expect((error as TRPCError).message).toContain('Row 4')
      expect((error as TRPCError).cause).toMatchObject({
        code: 'SHARED_EXPENSE_IMPORT_INVALID_ROW',
        params: { rowNumber: 4, field: 'amount' },
      })
    }
  })
})

describe('deriveSharedExpenseImportRowRequestId', () => {
  it('derives stable UUIDs per import request, stage, and row', () => {
    const base = {
      importRequestId: '00000000-0000-4000-8000-000000000001',
      stage: 'draft' as const,
      rowId: 'row-1',
    }
    const first = deriveSharedExpenseImportRowRequestId(base)
    expect(first).toBe(deriveSharedExpenseImportRowRequestId(base))
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(
      deriveSharedExpenseImportRowRequestId({ ...base, stage: 'create' }),
    ).not.toBe(first)
    expect(
      deriveSharedExpenseImportRowRequestId({ ...base, rowId: 'row-2' }),
    ).not.toBe(first)
  })
})

describe('findSharedExpenseImportDuplicates', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    prismaMock.expenseFileImportSource.findMany.mockResolvedValue([] as never)
    prismaMock.expense.findMany.mockResolvedValue([] as never)
  })

  it('flags matching rows within the same file', async () => {
    const rowA = makeRow({ rowId: 'row-a', rowNumber: 1 })
    const rowB = makeRow({
      rowId: 'row-b',
      rowNumber: 2,
      source: {
        baseFingerprint: rowA.source.baseFingerprint,
        originFingerprint: 'c'.repeat(64),
      },
    })
    const result = await findSharedExpenseImportDuplicates(
      {
        accountId: 'me',
        participants,
        friends,
        rows: [rowA, rowB],
      },
      prismaMock,
    )
    expect(result.rows[0]?.matches).toEqual([])
    expect(result.rows[1]?.matches).toEqual([
      expect.objectContaining({
        kind: 'CURRENT_FILE',
        sourceRowId: 'row-a',
      }),
    ])
  })

  it('returns exact import provenance matches and skips replay of the same import request', async () => {
    const row = makeRow()
    const importKey = sharedExpenseImportKey('me', row.source.originFingerprint)
    prismaMock.expenseFileImportSource.findMany.mockResolvedValue([
      {
        importKey,
        meta: { importRequestId: 'req-1', rowId: row.rowId },
        expense: {
          id: 'expense-1',
          title: 'Dinner',
          expenseDate: new Date('2026-05-01T12:00:00.000Z'),
          expenseTimeZone: 'UTC',
          amount: 3000,
          originalAmount: null,
          originalCurrency: null,
          ledger: { currency: '$', currencyCode: 'USD' },
          sharedExpense: { id: 'shared-1', participants: [] },
        },
      },
    ] as never)

    const preview = await findSharedExpenseImportDuplicates(
      { accountId: 'me', participants, friends, rows: [row] },
      prismaMock,
    )
    expect(preview.rows[0]?.matches).toEqual([
      expect.objectContaining({
        key: 'EXACT_IMPORT:expense-1',
        kind: 'EXACT_IMPORT',
        expenseId: 'expense-1',
        amount: 3000,
        currency: 'USD',
        expenseDate: '2026-05-01',
      }),
    ])

    const replay = await findSharedExpenseImportDuplicates(
      {
        accountId: 'me',
        participants,
        friends,
        rows: [row],
        currentImportRequestId: 'req-1',
      },
      prismaMock,
    )
    expect(replay.rows[0]?.matches).toEqual([])
  })

  it('matches similar existing shared expenses by title, date, amount, currency, and friend set', async () => {
    const candidate = {
      id: 'expense-existing',
      title: ' dinner ',
      expenseDate: new Date('2026-05-01T12:00:00.000Z'),
      expenseTimeZone: 'UTC',
      amount: 3000,
      originalAmount: null,
      originalCurrency: null,
      ledger: { currency: '$', currencyCode: 'USD' },
      sharedExpense: {
        id: 'shared-existing',
        participants: [
          { accountId: 'me', pendingFriendGroupId: null, removedAt: null },
          { accountId: 'bob', pendingFriendGroupId: null, removedAt: null },
        ],
      },
    }
    prismaMock.expense.findMany.mockResolvedValue([candidate] as never)
    const matched = await findSharedExpenseImportDuplicates(
      { accountId: 'me', participants, friends, rows: [makeRow()] },
      prismaMock,
    )
    expect(matched.rows[0]?.matches).toEqual([
      expect.objectContaining({
        key: 'EXISTING_SHARED_EXPENSE:expense-existing',
        kind: 'EXISTING_SHARED_EXPENSE',
        expenseId: 'expense-existing',
      }),
    ])

    prismaMock.expense.findMany.mockResolvedValue([
      {
        ...candidate,
        sharedExpense: {
          id: 'shared-existing',
          participants: [
            { accountId: 'me', pendingFriendGroupId: null, removedAt: null },
            {
              accountId: null,
              pendingFriendGroupId: 'fg-other',
              removedAt: null,
            },
          ],
        },
      },
    ] as never)
    const differentFriends = await findSharedExpenseImportDuplicates(
      { accountId: 'me', participants, friends, rows: [makeRow()] },
      prismaMock,
    )
    expect(differentFriends.rows[0]?.matches).toEqual([])
  })
})

describe('importSharedExpenses', () => {
  const requestId = '00000000-0000-4000-8000-000000000010'

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listShareableFriends.mockResolvedValue({ friends })
    prismaMock.expenseFileImportSource.findMany.mockResolvedValue([] as never)
    prismaMock.expense.findMany.mockResolvedValue([] as never)
    prismaMock.expenseFileImportSource.upsert.mockResolvedValue({} as never)
  })

  it('creates multi-friend drafts and expenses with deterministic ids and provenance', async () => {
    const row = makeRow({
      paidFor: [
        { sourceParticipantId: 'p-bob', shares: 1000 },
        { sourceParticipantId: 'p-cara', shares: 1000 },
        { sourceParticipantId: 'p-self', shares: 1000 },
      ],
    })
    const draftRequestId = deriveSharedExpenseImportRowRequestId({
      importRequestId: requestId,
      stage: 'draft',
      rowId: row.rowId,
    })
    const createRequestId = deriveSharedExpenseImportRowRequestId({
      importRequestId: requestId,
      stage: 'create',
      rowId: row.rowId,
    })
    mocks.startSharedExpenseDraft.mockResolvedValue({
      id: 'shared-1',
      ledgerId: 'ledger-1',
      currency: '$',
      currencyCode: 'USD',
      participants: [
        {
          id: 'lp-self',
          accountId: 'me',
          name: 'Me',
          image: null,
          pending: false,
        },
        {
          id: 'lp-bob',
          accountId: 'bob',
          name: 'Bob',
          image: null,
          pending: false,
        },
        {
          id: 'lp-cara',
          accountId: null,
          name: 'Cara',
          image: null,
          pending: true,
          pendingFriendGroupId: 'fg-pending',
        },
      ],
    })
    mocks.createSharedExpense.mockResolvedValue({
      expenseId: 'shared-1',
      version: 1,
    })

    const result = await importSharedExpenses({
      requestId,
      accountId: 'me',
      participants,
      rows: [row],
    })

    expect(mocks.startSharedExpenseDraft).toHaveBeenCalledWith({
      requestId: draftRequestId,
      friendGroupIds: ['fg-bob', 'fg-pending'],
      currencyCode: 'USD',
      accountId: 'me',
    })
    expect(mocks.createSharedExpense).toHaveBeenCalledWith({
      sharedExpenseId: 'shared-1',
      requestId: createRequestId,
      accountId: 'me',
      expense: expect.objectContaining({
        title: 'Dinner',
        amount: 3000,
        expenseDate: new Date('2026-05-01T12:00:00.000Z'),
        expenseTimeZone: 'UTC',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ participant: 'lp-bob', shares: 3000 }],
        paidFor: [
          { participant: 'lp-bob', shares: 1000 },
          { participant: 'lp-cara', shares: 1000 },
          { participant: 'lp-self', shares: 1000 },
        ],
      }),
    })
    expect(prismaMock.expenseFileImportSource.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { expenseId: 'shared-1' },
        create: expect.objectContaining({
          ledgerId: 'ledger-1',
          provider: 'SHARED_EXPENSE_CSV',
          importKey: sharedExpenseImportKey('me', row.source.originFingerprint),
          importedByAccountId: 'me',
          meta: expect.objectContaining({
            importRequestId: requestId,
            rowId: row.rowId,
            rowNumber: 1,
          }),
        }),
      }),
    )
    expect(result).toEqual({
      importedCount: 1,
      expenses: [
        {
          rowId: row.rowId,
          rowNumber: 1,
          sharedExpenseId: 'shared-1',
          expenseId: 'shared-1',
          ledgerId: 'ledger-1',
          currency: '$',
          currencyCode: 'USD',
          friendGroupIds: ['fg-bob', 'fg-pending'],
        },
      ],
    })
  })

  it('rejects unapproved duplicates before creating any draft', async () => {
    const row = makeRow()
    const importKey = sharedExpenseImportKey('me', row.source.originFingerprint)
    prismaMock.expenseFileImportSource.findMany.mockResolvedValue([
      {
        importKey,
        meta: { importRequestId: 'other-request', rowId: row.rowId },
        expense: {
          id: 'expense-existing',
          title: 'Dinner',
          expenseDate: new Date('2026-05-01T12:00:00.000Z'),
          expenseTimeZone: 'UTC',
          amount: 3000,
          originalAmount: null,
          originalCurrency: null,
          ledger: { currency: '$', currencyCode: 'USD' },
          sharedExpense: { id: 'shared-existing', participants: [] },
        },
      },
    ] as never)

    await expect(
      importSharedExpenses({
        requestId,
        accountId: 'me',
        participants,
        rows: [row],
      }),
    ).rejects.toMatchObject({
      name: 'SharedExpenseImportDuplicateError',
    })
    await expect(
      importSharedExpenses({
        requestId,
        accountId: 'me',
        participants,
        rows: [row],
      }),
    ).rejects.toBeInstanceOf(SharedExpenseImportDuplicateError)
    expect(mocks.startSharedExpenseDraft).not.toHaveBeenCalled()
  })

  it('replays a same-request retry after a partial failure without duplicate approval', async () => {
    const row = makeRow()
    const importKey = sharedExpenseImportKey('me', row.source.originFingerprint)
    prismaMock.expenseFileImportSource.findMany.mockResolvedValue([
      {
        importKey,
        meta: { importRequestId: requestId, rowId: row.rowId },
        expense: {
          id: 'shared-1',
          title: 'Dinner',
          expenseDate: new Date('2026-05-01T12:00:00.000Z'),
          expenseTimeZone: 'UTC',
          amount: 3000,
          originalAmount: null,
          originalCurrency: null,
          ledger: { currency: '$', currencyCode: 'USD' },
          sharedExpense: { id: 'shared-1', participants: [] },
        },
      },
    ] as never)
    prismaMock.expense.findMany.mockResolvedValue([
      {
        id: 'shared-1',
        title: 'Dinner',
        expenseDate: new Date('2026-05-01T12:00:00.000Z'),
        expenseTimeZone: 'UTC',
        amount: 3000,
        originalAmount: null,
        originalCurrency: null,
        ledger: { currency: '$', currencyCode: 'USD' },
        sharedExpense: {
          id: 'shared-1',
          participants: [
            { accountId: 'me', pendingFriendGroupId: null, removedAt: null },
            { accountId: 'bob', pendingFriendGroupId: null, removedAt: null },
          ],
        },
      },
    ] as never)
    mocks.startSharedExpenseDraft.mockResolvedValue({
      id: 'shared-1',
      ledgerId: 'ledger-1',
      currency: '$',
      currencyCode: 'USD',
      participants: [
        {
          id: 'lp-self',
          accountId: 'me',
          name: 'Me',
          image: null,
          pending: false,
        },
        {
          id: 'lp-bob',
          accountId: 'bob',
          name: 'Bob',
          image: null,
          pending: false,
        },
      ],
    })
    mocks.createSharedExpense.mockResolvedValue({
      expenseId: 'shared-1',
      version: 1,
    })

    await expect(
      importSharedExpenses({
        requestId,
        accountId: 'me',
        participants,
        rows: [row],
      }),
    ).resolves.toMatchObject({ importedCount: 1 })
  })

  it('uses the original supported currency for the draft without adding a conversion', async () => {
    mocks.startSharedExpenseDraft.mockResolvedValue({
      id: 'shared-fx',
      ledgerId: 'ledger-fx',
      currency: '€',
      currencyCode: 'EUR',
      participants: [
        {
          id: 'lp-self',
          accountId: 'me',
          name: 'Me',
          image: null,
          pending: false,
        },
        {
          id: 'lp-bob',
          accountId: 'bob',
          name: 'Bob',
          image: null,
          pending: false,
        },
      ],
    })
    mocks.createSharedExpense.mockResolvedValue({
      expenseId: 'shared-fx',
      version: 1,
    })

    const result = await importSharedExpenses({
      requestId,
      accountId: 'me',
      participants,
      rows: [makeRow({ currency: 'EUR' })],
    })

    expect(mocks.startSharedExpenseDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        friendGroupIds: ['fg-bob'],
        currencyCode: 'EUR',
      }),
    )
    const expense = mocks.createSharedExpense.mock.calls[0]?.[0]?.expense
    expect(expense).toMatchObject({ amount: 3000 })
    expect(expense).not.toHaveProperty('conversion')
    expect(result.expenses[0]).toMatchObject({
      currency: '€',
      currencyCode: 'EUR',
    })
  })

  it('does not map a pending friend from the draft by name alone', async () => {
    mocks.startSharedExpenseDraft.mockResolvedValue({
      id: 'shared-pending',
      ledgerId: 'ledger-pending',
      currency: '$',
      currencyCode: 'USD',
      participants: [
        {
          id: 'lp-self',
          accountId: 'me',
          name: 'Me',
          image: null,
          pending: false,
        },
        {
          id: 'lp-cara',
          accountId: null,
          name: 'Cara',
          image: null,
          pending: true,
        },
      ],
    })
    const row = makeRow({
      paidBy: [{ sourceParticipantId: 'p-self', shares: 3000 }],
      paidFor: [
        { sourceParticipantId: 'p-cara', shares: 1500 },
        { sourceParticipantId: 'p-self', shares: 1500 },
      ],
    })
    await expect(
      importSharedExpenses({
        requestId,
        accountId: 'me',
        participants,
        rows: [row],
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    expect(mocks.createSharedExpense).not.toHaveBeenCalled()
  })

  it('replays when a completed create has no provenance row yet', async () => {
    const row = makeRow()
    const createRequestId = deriveSharedExpenseImportRowRequestId({
      importRequestId: requestId,
      stage: 'create',
      rowId: row.rowId,
    })
    prismaMock.idempotencyRequest.findMany.mockResolvedValue([
      { requestId: createRequestId },
    ] as never)
    prismaMock.expense.findMany.mockResolvedValue([
      {
        id: 'shared-1',
        title: 'Dinner',
        expenseDate: new Date('2026-05-01T12:00:00.000Z'),
        expenseTimeZone: 'UTC',
        amount: 3000,
        originalAmount: null,
        originalCurrency: null,
        ledger: { currency: '$', currencyCode: 'USD' },
        sharedExpense: {
          id: 'shared-1',
          participants: [
            { accountId: 'me', pendingFriendGroupId: null, removedAt: null },
            { accountId: 'bob', pendingFriendGroupId: null, removedAt: null },
          ],
        },
      },
    ] as never)
    mocks.startSharedExpenseDraft.mockResolvedValue({
      id: 'shared-1',
      ledgerId: 'ledger-1',
      currency: '$',
      currencyCode: 'USD',
      participants: [
        {
          id: 'lp-self',
          accountId: 'me',
          name: 'Me',
          image: null,
          pending: false,
        },
        {
          id: 'lp-bob',
          accountId: 'bob',
          name: 'Bob',
          image: null,
          pending: false,
        },
      ],
    })
    mocks.createSharedExpense.mockResolvedValue({
      expenseId: 'shared-1',
      version: 1,
    })

    await expect(
      importSharedExpenses({
        requestId,
        accountId: 'me',
        participants,
        rows: [row],
      }),
    ).resolves.toMatchObject({ importedCount: 1 })
    expect(prismaMock.expenseFileImportSource.upsert).toHaveBeenCalledTimes(1)
  })

  it('rejects a draft whose currency differs from the imported row', async () => {
    mocks.startSharedExpenseDraft.mockResolvedValue({
      id: 'shared-1',
      ledgerId: 'ledger-1',
      currency: '€',
      currencyCode: 'EUR',
      participants: [
        {
          id: 'lp-self',
          accountId: 'me',
          name: 'Me',
          image: null,
          pending: false,
        },
        {
          id: 'lp-bob',
          accountId: 'bob',
          name: 'Bob',
          image: null,
          pending: false,
        },
      ],
    })
    await expect(
      importSharedExpenses({
        requestId,
        accountId: 'me',
        participants,
        rows: [makeRow()],
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
  })
})
