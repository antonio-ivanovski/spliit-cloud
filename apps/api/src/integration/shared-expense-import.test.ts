import { createHash } from 'node:crypto'

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { GroupMemberStatus, prisma } from '@spliit/db'

import { getGroupBalances } from '../lib/api/balances'
import { createFriendLedger } from '../lib/api/friends'
import type {
  SharedExpenseImportParticipantMapping,
  SharedExpenseImportRowInput,
} from '../lib/api/shared-expense-import'
import type * as CurrencyRates from '../lib/currency-rates'
import { sharedExpenseImportRouter } from '../trpc/routers/sharedExpenseImport'
import { checkDbConnection, testRunId } from './setup'

const rateState = vi.hoisted(() => ({
  failNext: false,
}))

vi.mock('../lib/currency-rates', async (importOriginal) => {
  const actual = await importOriginal<CurrencyRates>()
  return {
    ...actual,
    getCurrencyRates: vi.fn(
      async (requests: CurrencyRates.BatchRateRequest[]) => {
        if (rateState.failNext) {
          rateState.failNext = false
          throw new Error('provider down')
        }
        return requests.map((request) => {
          const base = request.base.toUpperCase()
          const target = request.target.toUpperCase()
          const rate =
            base === 'EUR' && target === 'USD'
              ? 1.1
              : base === 'EUR' && target === 'GBP'
                ? 0.85
                : base === 'USD' && target === 'EUR'
                  ? 0.9
                  : 1
          return {
            ok: true as const,
            rate: {
              rate,
              requestedDate: request.date,
              asOfDate: request.date,
              base,
              target,
              sources: [
                {
                  provider: 'frankfurter' as const,
                  base,
                  target,
                },
              ],
            },
          }
        })
      },
    ),
  }
})

await checkDbConnection()

type TestAccount = {
  id: string
  email: string
  name: string
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`
}

function fingerprint(seed: string): string {
  return createHash('sha256').update(seed).digest('hex')
}

describe('Shared expense CSV import — real DB', () => {
  const runId = testRunId()
  const createdAccountIds = new Set<string>()
  const trackedGroupIds = new Set<string>()
  const trackedLedgerIds = new Set<string>()
  let setupCounter = 0

  function makeCaller(account: TestAccount) {
    return sharedExpenseImportRouter.createCaller({
      auth: {
        session: { id: `sess-${account.id}`, createdAt: new Date() },
        user: {
          id: account.id,
          email: account.email,
          emailVerified: true,
          name: account.name,
          image: null,
        },
      },
    } as never)
  }

  async function createAccounts(
    entries: Array<{ key: string; name: string }>,
  ): Promise<Record<string, TestAccount>> {
    const prefix = `imp-${runId}-${++setupCounter}`
    const result: Record<string, TestAccount> = {}
    for (const entry of entries) {
      const account: TestAccount = {
        id: `acct-${prefix}-${entry.key}`,
        email: `${prefix}-${entry.key}@test.example`,
        name: entry.name,
      }
      await prisma.user.create({
        data: {
          id: account.id,
          email: account.email,
          emailVerified: true,
          name: account.name,
        },
      })
      createdAccountIds.add(account.id)
      result[entry.key] = account
    }
    return result
  }

  async function trackFriendGroup(groupId: string) {
    trackedGroupIds.add(groupId)
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
      select: { ledgerId: true },
    })
    trackedLedgerIds.add(group.ledgerId)
  }

  async function makeFriendLedger(
    caller: TestAccount,
    peer: TestAccount,
    currency: string,
    currencyCode: string,
  ) {
    const result = await createFriendLedger({
      callerAccountId: caller.id,
      peer: { accountId: peer.id },
      currency,
      currencyCode,
    })
    await trackFriendGroup(result.groupId)
    return result.groupId
  }

  async function makePendingFriend(
    caller: TestAccount,
    temporaryName: string,
    currency: string,
    currencyCode: string,
  ) {
    const result = await createFriendLedger({
      callerAccountId: caller.id,
      peer: {
        email: `pending-${runId}-${++setupCounter}@test.example`,
        temporaryName,
      },
      currency,
      currencyCode,
    })
    await trackFriendGroup(result.groupId)
    return result.groupId
  }

  function makeRow(args: {
    rowNumber: number
    rowId: string
    title: string
    amount: number
    currency: string
    category?: string
    paidBy: Array<{ sourceParticipantId: string; shares: number }>
    paidFor: Array<{ sourceParticipantId: string; shares: number }>
    splitMode?: SharedExpenseImportRowInput['splitMode']
    paidBySplitMode?: SharedExpenseImportRowInput['paidBySplitMode']
  }): SharedExpenseImportRowInput {
    return {
      rowId: args.rowId,
      rowNumber: args.rowNumber,
      source: {
        baseFingerprint: fingerprint(`base:${runId}:${args.rowId}`),
        originFingerprint: fingerprint(`origin:${runId}:${args.rowId}`),
      },
      title: args.title,
      expenseDate: '2026-06-15',
      expenseTimeZone: 'UTC',
      amount: args.amount,
      currency: args.currency,
      category: args.category ?? 'general',
      splitMode: args.splitMode ?? 'EVENLY',
      paidBySplitMode: args.paidBySplitMode ?? 'BY_AMOUNT',
      paidBy: args.paidBy,
      paidFor: args.paidFor,
    }
  }

  async function friendGroupBetween(a: string, b: string) {
    return prisma.group.findFirstOrThrow({
      where: { groupType: 'FRIEND', friendPairKey: pairKey(a, b) },
      include: {
        ledger: true,
        members: {
          where: { status: GroupMemberStatus.ACTIVE },
          include: { ledgerParticipant: true },
        },
      },
    })
  }

  beforeEach(() => {
    rateState.failNext = false
  })

  afterAll(async () => {
    const discoveredGroups = await prisma.group
      .findMany({
        where: {
          members: { some: { accountId: { in: [...createdAccountIds] } } },
        },
        select: { id: true, ledgerId: true },
      })
      .catch(() => [])
    for (const group of discoveredGroups) {
      trackedGroupIds.add(group.id)
      trackedLedgerIds.add(group.ledgerId)
    }
    const discoveredShared = await prisma.sharedExpense
      .findMany({
        where: { createdByAccountId: { in: [...createdAccountIds] } },
        select: { ledgerId: true },
      })
      .catch(() => [])
    for (const row of discoveredShared) trackedLedgerIds.add(row.ledgerId)

    for (const ledgerId of trackedLedgerIds) {
      await prisma.expenseDocument
        .deleteMany({ where: { ledgerId } })
        .catch(() => {})
      await prisma.ledger.delete({ where: { id: ledgerId } }).catch(() => {})
    }
    for (const groupId of trackedGroupIds) {
      await prisma.group.delete({ where: { id: groupId } }).catch(() => {})
    }
    await prisma.user
      .deleteMany({ where: { id: { in: [...createdAccountIds] } } })
      .catch(() => {})
  })

  it('imports the original currency with pending and mixed-currency friends', async () => {
    const accounts = await createAccounts([
      { key: 'owner', name: 'Import Owner' },
      { key: 'usd', name: 'Same Name Friend' },
    ])
    const owner = accounts.owner!
    const usdFriend = accounts.usd!
    const usdGroupId = await makeFriendLedger(owner, usdFriend, '$', 'USD')
    const pendingGroupId = await makePendingFriend(
      owner,
      usdFriend.name,
      '£',
      'GBP',
    )
    const participants: SharedExpenseImportParticipantMapping[] = [
      { sourceParticipantId: 'p-self', sourceName: owner.name, mode: 'SELF' },
      {
        sourceParticipantId: 'p-usd',
        sourceName: usdFriend.name,
        mode: 'FRIEND',
        friendGroupId: usdGroupId,
      },
      {
        sourceParticipantId: 'p-pending',
        sourceName: usdFriend.name,
        mode: 'FRIEND',
        friendGroupId: pendingGroupId,
      },
    ]
    const row = makeRow({
      rowNumber: 1,
      rowId: 'mixed-pending-row',
      title: 'Mixed pending dinner',
      amount: 6000,
      currency: 'EUR',
      paidBy: [{ sourceParticipantId: 'p-self', shares: 6000 }],
      paidFor: [
        { sourceParticipantId: 'p-self', shares: 1 },
        { sourceParticipantId: 'p-usd', shares: 1 },
        { sourceParticipantId: 'p-pending', shares: 1 },
      ],
    })

    const result = await makeCaller(owner).importCsv({
      requestId: crypto.randomUUID(),
      participants,
      rows: [row],
    })

    expect(result).toMatchObject({
      importedCount: 1,
      expenses: [
        {
          rowId: row.rowId,
          currency: '€',
          currencyCode: 'EUR',
          friendGroupIds: [usdGroupId, pendingGroupId],
        },
      ],
    })

    const shared = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: result.expenses[0]!.sharedExpenseId },
      include: {
        ledger: true,
        expense: { include: { paidByList: true, paidFor: true } },
        participants: true,
      },
    })
    expect(shared.ledger).toMatchObject({
      currency: '€',
      currencyCode: 'EUR',
    })
    expect(shared.expense).toMatchObject({
      amount: 6000,
      originalAmount: null,
      originalCurrency: null,
      conversionRate: null,
      conversionSource: null,
      categoryId: 'general',
      paidBySplitMode: 'BY_AMOUNT',
      splitMode: 'EVENLY',
    })
    expect(shared.expense?.paidByList).toEqual([
      expect.objectContaining({ shares: 6000 }),
    ])
    expect(shared.expense?.paidFor).toHaveLength(3)
    expect(shared.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountId: owner.id,
          pendingFriendGroupId: null,
        }),
        expect.objectContaining({
          accountId: usdFriend.id,
          pendingFriendGroupId: null,
        }),
        expect.objectContaining({
          accountId: null,
          pendingFriendGroupId: pendingGroupId,
        }),
      ]),
    )
    expect(shared.fxSnapshots).toEqual({
      version: 1,
      snapshots: expect.arrayContaining([
        expect.objectContaining({
          from: { currency: '€', currencyCode: 'EUR' },
          to: { currency: '$', currencyCode: 'USD' },
          rate: 1.1,
          source: 'EXCHANGE',
        }),
        expect.objectContaining({
          from: { currency: '€', currencyCode: 'EUR' },
          to: { currency: '£', currencyCode: 'GBP' },
          rate: 0.85,
          source: 'EXCHANGE',
        }),
      ]),
    })
    expect(
      (shared.fxSnapshots as { snapshots: unknown[] }).snapshots,
    ).toHaveLength(2)

    const group = await friendGroupBetween(owner.id, usdFriend.id)
    const usdParticipant = group.members.find(
      (member) => member.accountId === usdFriend.id,
    )!.ledgerParticipant!.id
    expect(await getGroupBalances(usdGroupId)).toMatchObject({
      [usdParticipant]: { total: -2200 },
    })
  })

  it('imports signed refund rows as income and projects balances', async () => {
    const accounts = await createAccounts([
      { key: 'owner', name: 'Refund Owner' },
      { key: 'friend', name: 'Refund Friend' },
    ])
    const owner = accounts.owner!
    const friend = accounts.friend!
    const groupId = await makeFriendLedger(owner, friend, '$', 'USD')
    const participants: SharedExpenseImportParticipantMapping[] = [
      { sourceParticipantId: 'p-self', sourceName: owner.name, mode: 'SELF' },
      {
        sourceParticipantId: 'p-friend',
        sourceName: friend.name,
        mode: 'FRIEND',
        friendGroupId: groupId,
      },
    ]
    const row = makeRow({
      rowNumber: 1,
      rowId: 'refund-row',
      title: 'Refund',
      amount: -6000,
      currency: 'USD',
      category: 'income',
      paidBy: [{ sourceParticipantId: 'p-self', shares: -6000 }],
      paidFor: [
        { sourceParticipantId: 'p-self', shares: 1 },
        { sourceParticipantId: 'p-friend', shares: 1 },
      ],
    })

    const result = await makeCaller(owner).importCsv({
      requestId: crypto.randomUUID(),
      participants,
      rows: [row],
    })

    const shared = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: result.expenses[0]!.sharedExpenseId },
      include: {
        expense: { include: { paidByList: true } },
      },
    })
    expect(shared.expense).toMatchObject({
      amount: -6000,
      categoryId: 'income',
      paidBySplitMode: 'BY_AMOUNT',
      splitMode: 'EVENLY',
    })
    expect(shared.expense?.paidByList).toEqual([
      expect.objectContaining({ shares: -6000 }),
    ])

    const group = await friendGroupBetween(owner.id, friend.id)
    const friendParticipant = group.members.find(
      (member) => member.accountId === friend.id,
    )!.ledgerParticipant!.id
    expect(await getGroupBalances(groupId)).toMatchObject({
      [friendParticipant]: { total: 3000 },
    })
  })

  it('replays idempotently and blocks a new request for the same rows', async () => {
    const accounts = await createAccounts([
      { key: 'owner', name: 'Retry Owner' },
      { key: 'friend', name: 'Retry Friend' },
    ])
    const owner = accounts.owner!
    const friend = accounts.friend!
    const groupId = await makeFriendLedger(owner, friend, '$', 'USD')
    const participants: SharedExpenseImportParticipantMapping[] = [
      { sourceParticipantId: 'p-self', sourceName: owner.name, mode: 'SELF' },
      {
        sourceParticipantId: 'p-friend',
        sourceName: friend.name,
        mode: 'FRIEND',
        friendGroupId: groupId,
      },
    ]
    const rows = [
      makeRow({
        rowNumber: 1,
        rowId: 'retry-row-1',
        title: 'Retry dinner',
        amount: 3000,
        currency: 'USD',
        paidBy: [{ sourceParticipantId: 'p-self', shares: 3000 }],
        paidFor: [
          { sourceParticipantId: 'p-self', shares: 1 },
          { sourceParticipantId: 'p-friend', shares: 1 },
        ],
      }),
      makeRow({
        rowNumber: 2,
        rowId: 'retry-row-2',
        title: 'Retry taxi',
        amount: 4500,
        currency: 'USD',
        paidBy: [{ sourceParticipantId: 'p-self', shares: 4500 }],
        paidFor: [
          { sourceParticipantId: 'p-self', shares: 1 },
          { sourceParticipantId: 'p-friend', shares: 1 },
        ],
      }),
    ]
    const requestId = crypto.randomUUID()
    const caller = makeCaller(owner)

    const first = await caller.importCsv({
      requestId,
      participants,
      rows,
    })
    expect(first.importedCount).toBe(2)
    const firstIds = first.expenses.map((expense) => expense.expenseId)
    expect(new Set(firstIds).size).toBe(2)

    const replay = await caller.importCsv({
      requestId,
      participants,
      rows,
    })
    expect(replay.expenses.map((expense) => expense.expenseId)).toEqual(
      firstIds,
    )
    expect(
      await prisma.expense.count({ where: { createdByAccountId: owner.id } }),
    ).toBe(2)
    expect(
      await prisma.sharedExpense.count({
        where: { createdByAccountId: owner.id },
      }),
    ).toBe(2)

    const preview = await caller.previewDuplicates({ participants, rows })
    expect(preview.rows).toEqual(
      rows.map((row) =>
        expect.objectContaining({
          rowId: row.rowId,
          matches: [
            expect.objectContaining({
              kind: 'EXACT_IMPORT',
              expenseId: expect.any(String),
            }),
          ],
        }),
      ),
    )

    await expect(
      caller.importCsv({
        requestId: crypto.randomUUID(),
        participants,
        rows,
      }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      cause: {
        code: 'SHARED_EXPENSE_IMPORT_DUPLICATE_CONFLICT',
      },
    })
    expect(
      await prisma.expense.count({ where: { createdByAccountId: owner.id } }),
    ).toBe(2)
  })

  it('resumes a partial failure on retry without duplicating completed rows', async () => {
    const accounts = await createAccounts([
      { key: 'owner', name: 'Partial Owner' },
      { key: 'usd', name: 'Partial USD' },
      { key: 'eur', name: 'Partial EUR' },
    ])
    const owner = accounts.owner!
    const usdFriend = accounts.usd!
    const eurFriend = accounts.eur!
    const usdGroupId = await makeFriendLedger(owner, usdFriend, '$', 'USD')
    const eurGroupId = await makeFriendLedger(owner, eurFriend, '€', 'EUR')
    const participants: SharedExpenseImportParticipantMapping[] = [
      { sourceParticipantId: 'p-self', sourceName: owner.name, mode: 'SELF' },
      {
        sourceParticipantId: 'p-usd',
        sourceName: usdFriend.name,
        mode: 'FRIEND',
        friendGroupId: usdGroupId,
      },
      {
        sourceParticipantId: 'p-eur',
        sourceName: eurFriend.name,
        mode: 'FRIEND',
        friendGroupId: eurGroupId,
      },
    ]
    const row1 = makeRow({
      rowNumber: 1,
      rowId: 'partial-row-1',
      title: 'Partial USD dinner',
      amount: 3000,
      currency: 'USD',
      paidBy: [{ sourceParticipantId: 'p-self', shares: 3000 }],
      paidFor: [
        { sourceParticipantId: 'p-self', shares: 1 },
        { sourceParticipantId: 'p-usd', shares: 1 },
      ],
    })
    const row2 = makeRow({
      rowNumber: 2,
      rowId: 'partial-row-2',
      title: 'Partial mixed lunch',
      amount: 4000,
      currency: 'USD',
      paidBy: [{ sourceParticipantId: 'p-self', shares: 4000 }],
      paidFor: [
        { sourceParticipantId: 'p-self', shares: 1 },
        { sourceParticipantId: 'p-usd', shares: 1 },
        { sourceParticipantId: 'p-eur', shares: 1 },
      ],
    })
    const requestId = crypto.randomUUID()
    const caller = makeCaller(owner)

    rateState.failNext = true
    await expect(
      caller.importCsv({ requestId, participants, rows: [row1, row2] }),
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' })

    const partialShared = await prisma.sharedExpense.findMany({
      where: { createdByAccountId: owner.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    expect(partialShared).toHaveLength(2)
    expect(partialShared.filter((row) => row.expenseId !== null)).toHaveLength(
      1,
    )
    const firstExpense = await prisma.expense.findFirstOrThrow({
      where: { createdByAccountId: owner.id },
    })
    const pendingDraft = partialShared.find((row) => row.expenseId === null)!
    expect(
      await prisma.expenseFileImportSource.count({
        where: { importedByAccountId: owner.id },
      }),
    ).toBe(1)

    const resumed = await caller.importCsv({
      requestId,
      participants,
      rows: [row1, row2],
    })
    expect(resumed.importedCount).toBe(2)
    expect(resumed.expenses[0]?.expenseId).toBe(firstExpense.id)
    const finalShared = await prisma.sharedExpense.findMany({
      where: { createdByAccountId: owner.id },
    })
    expect(finalShared).toHaveLength(2)
    expect(
      finalShared.find((row) => row.id === pendingDraft.id)?.expenseId,
    ).not.toBeNull()
    expect(
      await prisma.expense.count({ where: { createdByAccountId: owner.id } }),
    ).toBe(2)
    expect(
      await prisma.expenseFileImportSource.count({
        where: { importedByAccountId: owner.id },
      }),
    ).toBe(2)
  })

  it('returns a row-scoped error for an unsupported currency row and writes nothing', async () => {
    const accounts = await createAccounts([
      { key: 'owner', name: 'Unsupported Owner' },
      { key: 'friend', name: 'Unsupported Friend' },
    ])
    const owner = accounts.owner!
    const friend = accounts.friend!
    const groupId = await makeFriendLedger(owner, friend, '$', 'USD')
    const participants: SharedExpenseImportParticipantMapping[] = [
      { sourceParticipantId: 'p-self', sourceName: owner.name, mode: 'SELF' },
      {
        sourceParticipantId: 'p-friend',
        sourceName: friend.name,
        mode: 'FRIEND',
        friendGroupId: groupId,
      },
    ]
    const row = makeRow({
      rowNumber: 1,
      rowId: 'unsupported-row',
      title: 'Unsupported currency',
      amount: 1000,
      currency: 'ZZZ',
      paidBy: [{ sourceParticipantId: 'p-self', shares: 1000 }],
      paidFor: [
        { sourceParticipantId: 'p-self', shares: 1 },
        { sourceParticipantId: 'p-friend', shares: 1 },
      ],
    })

    await expect(
      makeCaller(owner).importCsv({
        requestId: crypto.randomUUID(),
        participants,
        rows: [row],
      }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Row 1: Currency ZZZ is not supported',
    })
    expect(
      await prisma.sharedExpense.count({
        where: { createdByAccountId: owner.id },
      }),
    ).toBe(0)
    expect(
      await prisma.expenseFileImportSource.count({
        where: { importedByAccountId: owner.id },
      }),
    ).toBe(0)
  })
})
