import { beforeEach, describe, expect, it, vi } from 'vitest'

import '../../../test/mocks'
import { prismaMock } from '../../../test/state'
import { friendPairKey } from './access'

const mocks = vi.hoisted(() => ({
  getGroupBalances: vi.fn(),
}))

vi.mock('../balances', () => ({
  getGroupBalances: mocks.getGroupBalances,
}))

import { getSharedExpenseSettlementAwareness } from './settlement-awareness'

const date = new Date('2026-01-01T00:00:00.000Z')

type ParticipantArgs = {
  id: string
  accountId?: string | null
  name?: string | null
  image?: string | null
  removedAt?: Date | null
  pendingFriendGroupId?: string | null
  displayName?: string | null
}

function participant(args: ParticipantArgs) {
  const accountId = args.accountId ?? null
  return {
    id: `row-${args.id}`,
    sharedExpenseId: 'shared-1',
    ledgerParticipantId: args.id,
    accountId,
    removedAt: args.removedAt ?? null,
    pendingFriendGroupId: args.pendingFriendGroupId ?? null,
    createdAt: date,
    ledgerParticipant: {
      id: args.id,
      displayName: args.displayName ?? null,
      removedAt: args.removedAt ?? null,
    },
    account: accountId
      ? {
          id: accountId,
          name: args.name ?? accountId,
          image: args.image ?? null,
        }
      : null,
  }
}

type ExpenseArgs = {
  amount?: number
  paidBy?: Array<{ ledgerParticipantId: string; shares: number }>
  paidFor?: Array<{ ledgerParticipantId: string; shares: number }>
  originalAmount?: number | null
  originalCurrency?: string | null
  conversionRate?: number | null
  conversionSource?: string | null
}

function expenseRow(args: ExpenseArgs = {}) {
  const amount = args.amount ?? 3000
  return {
    id: 'exp-1',
    ledgerId: 'ledger-se',
    createdAt: date,
    expenseDate: date,
    expenseTimeZone: 'UTC',
    categoryId: 'general',
    splitMode: 'EVENLY' as const,
    paidBySplitMode: 'BY_AMOUNT' as const,
    amount,
    originalAmount: args.originalAmount ?? null,
    originalCurrency: args.originalCurrency ?? null,
    conversionRate: args.conversionRate ?? null,
    conversionSource: args.conversionSource ?? null,
    paidByList: args.paidBy ?? [
      { ledgerParticipantId: 'sp-a', shares: amount },
    ],
    paidFor: args.paidFor ?? [
      { ledgerParticipantId: 'sp-a', shares: 1 },
      { ledgerParticipantId: 'sp-b', shares: 1 },
    ],
    items: [],
    itemizedRemainder: null,
  }
}

type SharedExpenseArgs = {
  participants?: Array<ReturnType<typeof participant>>
  expense?: ReturnType<typeof expenseRow> | null
  expenseId?: string | null
  fxSnapshots?: unknown
  ledger?: { currency: string; currencyCode: string | null }
  accessParticipant?: { id: string; ledgerParticipantId: string } | null
}

function setupSharedExpense(args: SharedExpenseArgs = {}) {
  const ledger = args.ledger ?? { currency: '$', currencyCode: 'USD' }
  const expenseId =
    args.expenseId === undefined
      ? args.expense === null
        ? null
        : 'exp-1'
      : args.expenseId
  const expense =
    args.expense === undefined
      ? expenseId === null
        ? null
        : expenseRow()
      : args.expense
  const participants = args.participants ?? [
    participant({ id: 'sp-a', accountId: 'acct-a', name: 'Alex' }),
    participant({ id: 'sp-b', accountId: 'acct-b', name: 'Bob' }),
  ]
  const accessRow = {
    id: 'shared-1',
    ledgerId: 'ledger-se',
    expenseId,
    createdByAccountId: 'acct-a',
    ledger: { id: 'ledger-se', ...ledger },
  }
  const detailRow = {
    id: 'shared-1',
    expenseId,
    fxSnapshots: args.fxSnapshots ?? null,
    ledger,
    participants,
    expense,
  }
  prismaMock.sharedExpense.findUnique.mockImplementation(((query: {
    select?: Record<string, unknown>
  }) => {
    if (query.select && 'participants' in query.select) {
      return Promise.resolve(detailRow)
    }
    return Promise.resolve(accessRow)
  }) as never)
  prismaMock.sharedExpenseParticipant.findFirst.mockResolvedValue(
    args.accessParticipant === undefined
      ? ({ id: 'sep-a', ledgerParticipantId: 'sp-a' } as never)
      : (args.accessParticipant as never),
  )
}

function activeGroupRow(args: {
  id?: string
  accountA?: string
  accountB?: string
  ledger?: { currency: string; currencyCode: string | null }
}) {
  const accountA = args.accountA ?? 'acct-a'
  const accountB = args.accountB ?? 'acct-b'
  return {
    id: args.id ?? 'grp-ab',
    friendPairKey: friendPairKey(accountA, accountB),
    ledger: args.ledger ?? { currency: '$', currencyCode: 'USD' },
    members: [
      {
        accountId: accountA,
        ledgerParticipant: { id: `lp-${accountA}` },
      },
      {
        accountId: accountB,
        ledgerParticipant: { id: `lp-${accountB}` },
      },
    ],
  }
}

function pendingGroupRow(args: {
  id?: string
  inviterAccountId?: string
  ledger?: { currency: string; currencyCode: string | null }
}) {
  return {
    id: args.id ?? 'grp-pending',
    groupType: 'FRIEND',
    ledgerId: 'ledger-pending',
    friendPairKey: null,
    ledger: args.ledger ?? { currency: '$', currencyCode: 'USD' },
    members: [
      {
        accountId: args.inviterAccountId ?? 'acct-a',
        ledgerParticipant: { id: 'lp-inviter' },
      },
    ],
    invitations: [{ id: 'inv-1', ledgerParticipantId: 'lp-pending' }],
  }
}

function balanceMap(totals: Record<string, number>) {
  return Object.fromEntries(
    Object.entries(totals).map(([id, total]) => [
      id,
      { paid: Math.max(total, 0), paidFor: Math.max(-total, 0), total },
    ]),
  )
}

function awareness(accountId = 'acct-a', sharedExpenseId = 'shared-1') {
  return getSharedExpenseSettlementAwareness({
    sharedExpenseId,
    accountId,
  })
}

beforeEach(() => {
  mocks.getGroupBalances.mockReset()
})

describe('getSharedExpenseSettlementAwareness', () => {
  it('returns the caller-owed direction with the whole pair ledger net', async () => {
    setupSharedExpense()
    prismaMock.group.findMany.mockResolvedValue([activeGroupRow({})] as never)
    mocks.getGroupBalances.mockResolvedValue(
      balanceMap({ 'lp-acct-a': 1500, 'lp-acct-b': -1500 }) as never,
    )

    const result = await awareness('acct-a')

    expect(result).toEqual({
      sharedExpenseId: 'shared-1',
      currency: '$',
      currencyCode: 'USD',
      pairs: [
        {
          participantId: 'sp-b',
          accountId: 'acct-b',
          name: 'Bob',
          image: null,
          pending: false,
          obligations: { youOwe: 0, peerOwesYou: 1500 },
          friendLedger: {
            groupId: 'grp-ab',
            pending: false,
            currency: '$',
            currencyCode: 'USD',
            net: 1500,
            projectionComplete: true,
            projectionIssue: null,
            settled: false,
          },
        },
      ],
    })
    expect(mocks.getGroupBalances).toHaveBeenCalledTimes(1)
    expect(mocks.getGroupBalances).toHaveBeenCalledWith(
      'grp-ab',
      undefined,
      expect.anything(),
    )
  })

  it('returns the caller-owed direction when the caller is the debtor', async () => {
    setupSharedExpense({
      accessParticipant: { id: 'sep-b', ledgerParticipantId: 'sp-b' },
    })
    prismaMock.group.findMany.mockResolvedValue([activeGroupRow({})] as never)
    mocks.getGroupBalances.mockResolvedValue(
      balanceMap({ 'lp-acct-a': 1500, 'lp-acct-b': -1500 }) as never,
    )

    const result = await awareness('acct-b')

    expect(result.pairs).toEqual([
      expect.objectContaining({
        participantId: 'sp-a',
        accountId: 'acct-a',
        name: 'Alex',
        obligations: { youOwe: 1500, peerOwesYou: 0 },
        friendLedger: expect.objectContaining({
          net: -1500,
          settled: false,
        }),
      }),
    ])
  })

  it('reports settled from a zero whole-ledger net even though this expense has a nonzero obligation', async () => {
    setupSharedExpense()
    prismaMock.group.findMany.mockResolvedValue([activeGroupRow({})] as never)
    mocks.getGroupBalances.mockResolvedValue(
      balanceMap({ 'lp-acct-a': 0, 'lp-acct-b': 0 }) as never,
    )

    const result = await awareness('acct-a')

    expect(result.pairs[0]?.obligations).toEqual({
      youOwe: 0,
      peerOwesYou: 1500,
    })
    expect(result.pairs[0]?.friendLedger).toMatchObject({
      net: 0,
      settled: true,
      projectionComplete: true,
    })
  })

  it('never resolves a third-party pair or exposes its ledger data', async () => {
    setupSharedExpense({
      participants: [
        participant({ id: 'sp-a', accountId: 'acct-a', name: 'Alex' }),
        participant({ id: 'sp-b', accountId: 'acct-b', name: 'Bob' }),
        participant({ id: 'sp-c', accountId: 'acct-c', name: 'Cara' }),
      ],
      expense: expenseRow({
        amount: 3000,
        paidBy: [{ ledgerParticipantId: 'sp-a', shares: 3000 }],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-b', shares: 1 },
          { ledgerParticipantId: 'sp-c', shares: 1 },
        ],
      }),
      accessParticipant: { id: 'sep-b', ledgerParticipantId: 'sp-b' },
    })
    prismaMock.group.findMany.mockResolvedValue([activeGroupRow({})] as never)
    mocks.getGroupBalances.mockResolvedValue(
      balanceMap({ 'lp-acct-a': 1000, 'lp-acct-b': -1000 }) as never,
    )

    const result = await awareness('acct-b')

    expect(result.pairs).toHaveLength(1)
    expect(result.pairs[0]).toMatchObject({
      participantId: 'sp-a',
      accountId: 'acct-a',
      obligations: { youOwe: 1000, peerOwesYou: 0 },
    })
    expect(prismaMock.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          friendPairKey: {
            in: [friendPairKey('acct-b', 'acct-a')],
          },
        }),
      }),
    )
    expect(mocks.getGroupBalances).toHaveBeenCalledTimes(1)
    expect(mocks.getGroupBalances.mock.calls[0]?.[0]).toBe('grp-ab')
    expect(JSON.stringify(result)).not.toContain('acct-c')
    expect(JSON.stringify(result)).not.toContain('Cara')
  })

  it('rejects callers without active shared-expense access before reading pair ledgers', async () => {
    setupSharedExpense({ accessParticipant: null })

    await expect(awareness('acct-b')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(prismaMock.sharedExpense.findUnique).toHaveBeenCalledTimes(1)
    expect(prismaMock.group.findMany).not.toHaveBeenCalled()
    expect(mocks.getGroupBalances).not.toHaveBeenCalled()
  })

  it('omits removed and deleted participants without touching their ledgers', async () => {
    setupSharedExpense({
      participants: [
        participant({ id: 'sp-a', accountId: 'acct-a', name: 'Alex' }),
        participant({
          id: 'sp-b',
          accountId: 'acct-b',
          name: 'Bob',
          removedAt: date,
        }),
        participant({ id: 'sp-c', accountId: null, name: null }),
      ],
      expense: expenseRow({
        amount: 3000,
        paidBy: [{ ledgerParticipantId: 'sp-a', shares: 3000 }],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-b', shares: 1 },
          { ledgerParticipantId: 'sp-c', shares: 1 },
        ],
      }),
    })

    const result = await awareness('acct-a')

    expect(result.pairs).toEqual([])
    expect(prismaMock.group.findMany).not.toHaveBeenCalled()
    expect(prismaMock.group.findUnique).not.toHaveBeenCalled()
    expect(mocks.getGroupBalances).not.toHaveBeenCalled()
  })

  it('uses the caller inviter pending friend ledger for a pending invitee', async () => {
    setupSharedExpense({
      participants: [
        participant({ id: 'sp-a', accountId: 'acct-a', name: 'Alex' }),
        participant({
          id: 'sp-pending',
          accountId: null,
          pendingFriendGroupId: 'grp-pending',
          displayName: 'Pending Bob',
        }),
      ],
      expense: expenseRow({
        amount: 3000,
        paidBy: [{ ledgerParticipantId: 'sp-a', shares: 3000 }],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-pending', shares: 1 },
        ],
      }),
    })
    prismaMock.group.findUnique.mockResolvedValue(pendingGroupRow({}) as never)
    mocks.getGroupBalances.mockResolvedValue(
      balanceMap({ 'lp-inviter': 0, 'lp-pending': 0 }) as never,
    )

    const result = await awareness('acct-a')

    expect(result.pairs).toEqual([
      {
        participantId: 'sp-pending',
        accountId: null,
        name: 'Pending Bob',
        image: null,
        pending: true,
        obligations: { youOwe: 0, peerOwesYou: 1500 },
        friendLedger: {
          groupId: 'grp-pending',
          pending: true,
          currency: '$',
          currencyCode: 'USD',
          net: 0,
          projectionComplete: true,
          projectionIssue: null,
          settled: true,
        },
      },
    ])
    expect(mocks.getGroupBalances).toHaveBeenCalledWith(
      'grp-pending',
      undefined,
      expect.anything(),
    )
  })

  it('replaces legacy pending invite emails with the public label', async () => {
    const legacyEmail = 'legacy-pending-awareness@test.example'
    setupSharedExpense({
      participants: [
        participant({ id: 'sp-a', accountId: 'acct-a', name: 'Alex' }),
        participant({
          id: 'sp-pending',
          accountId: null,
          pendingFriendGroupId: 'grp-pending',
          displayName: legacyEmail,
        }),
      ],
      expense: expenseRow({
        amount: 3000,
        paidBy: [{ ledgerParticipantId: 'sp-a', shares: 3000 }],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-pending', shares: 1 },
        ],
      }),
    })
    prismaMock.group.findUnique.mockResolvedValue(pendingGroupRow({}) as never)
    prismaMock.group.findMany.mockImplementation(async (query: unknown) => {
      const q = query as { select?: Record<string, unknown> }
      if (q.select && 'invitations' in q.select) {
        return [
          {
            id: 'grp-pending',
            invitations: [
              {
                type: 'EMAIL',
                email: legacyEmail,
                temporaryName: null,
                label: null,
              },
            ],
          },
        ] as never
      }
      return [] as never
    })
    mocks.getGroupBalances.mockResolvedValue(
      balanceMap({ 'lp-inviter': 0, 'lp-pending': 0 }) as never,
    )

    const result = await awareness('acct-a')

    expect(result.pairs).toHaveLength(1)
    expect(result.pairs[0]).toMatchObject({
      participantId: 'sp-pending',
      accountId: null,
      name: 'Pending invite',
      pending: true,
    })
    expect(JSON.stringify(result)).not.toContain(legacyEmail)
  })

  it('preserves explicit pending labels over legacy invite emails', async () => {
    const legacyEmail = 'legacy-labeled-awareness@test.example'
    setupSharedExpense({
      participants: [
        participant({ id: 'sp-a', accountId: 'acct-a', name: 'Alex' }),
        participant({
          id: 'sp-pending',
          accountId: null,
          pendingFriendGroupId: 'grp-pending',
          displayName: legacyEmail,
        }),
      ],
      expense: expenseRow({
        amount: 3000,
        paidBy: [{ ledgerParticipantId: 'sp-a', shares: 3000 }],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-pending', shares: 1 },
        ],
      }),
    })
    prismaMock.group.findUnique.mockResolvedValue(pendingGroupRow({}) as never)
    prismaMock.group.findMany.mockImplementation(async (query: unknown) => {
      const q = query as { select?: Record<string, unknown> }
      if (q.select && 'invitations' in q.select) {
        return [
          {
            id: 'grp-pending',
            invitations: [
              {
                type: 'EMAIL',
                email: legacyEmail,
                temporaryName: 'Pending Vera',
                label: null,
              },
            ],
          },
        ] as never
      }
      return [] as never
    })
    mocks.getGroupBalances.mockResolvedValue(
      balanceMap({ 'lp-inviter': 0, 'lp-pending': 0 }) as never,
    )

    const result = await awareness('acct-a')

    expect(result.pairs[0]).toMatchObject({
      name: 'Pending Vera',
      pending: true,
    })
    expect(JSON.stringify(result)).not.toContain(legacyEmail)
  })

  it('does not use another participant pending friend ledger for the caller', async () => {
    setupSharedExpense({
      participants: [
        participant({ id: 'sp-a', accountId: 'acct-a', name: 'Alex' }),
        participant({ id: 'sp-b', accountId: 'acct-b', name: 'Bob' }),
        participant({
          id: 'sp-pending',
          accountId: null,
          pendingFriendGroupId: 'grp-pending',
          displayName: 'Pending Cara',
        }),
      ],
      expense: expenseRow({
        amount: 3000,
        paidBy: [{ ledgerParticipantId: 'sp-b', shares: 3000 }],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-b', shares: 1 },
          { ledgerParticipantId: 'sp-pending', shares: 1 },
        ],
      }),
      accessParticipant: { id: 'sep-b', ledgerParticipantId: 'sp-b' },
    })
    prismaMock.group.findUnique.mockResolvedValue(
      pendingGroupRow({ inviterAccountId: 'acct-a' }) as never,
    )
    prismaMock.group.findMany.mockResolvedValue([] as never)
    mocks.getGroupBalances.mockResolvedValue(balanceMap({}) as never)

    const result = await awareness('acct-b')

    const pendingPair = result.pairs.find(
      (pair) => pair.participantId === 'sp-pending',
    )
    expect(pendingPair).toMatchObject({
      pending: true,
      obligations: { youOwe: 0, peerOwesYou: 1000 },
      friendLedger: null,
    })
    expect(mocks.getGroupBalances).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toContain('grp-pending')
  })

  it('uses frozen FX snapshots for mixed-currency projection completeness', async () => {
    setupSharedExpense({
      ledger: { currency: '$', currencyCode: 'USD' },
      fxSnapshots: {
        version: 1,
        snapshots: [
          {
            from: { currency: '$', currencyCode: 'USD' },
            to: { currency: '€', currencyCode: 'EUR' },
            rate: 0.5,
            source: 'CUSTOM',
            lookupDate: '2026-01-01',
            asOfDate: '2026-01-01',
          },
        ],
      },
    })
    prismaMock.group.findMany.mockResolvedValue([
      activeGroupRow({
        ledger: { currency: '€', currencyCode: 'EUR' },
      }),
    ] as never)
    mocks.getGroupBalances.mockResolvedValue(
      balanceMap({ 'lp-acct-a': 0, 'lp-acct-b': 0 }) as never,
    )

    const result = await awareness('acct-a')

    expect(result.pairs[0]?.friendLedger).toMatchObject({
      currency: '€',
      currencyCode: 'EUR',
      net: 0,
      projectionComplete: true,
      projectionIssue: null,
      settled: true,
    })
  })

  it('does not claim a mixed-currency pair is settled when the frozen snapshot is missing', async () => {
    setupSharedExpense({
      ledger: { currency: '$', currencyCode: 'USD' },
      fxSnapshots: null,
    })
    prismaMock.group.findMany.mockResolvedValue([
      activeGroupRow({
        ledger: { currency: '€', currencyCode: 'EUR' },
      }),
    ] as never)
    mocks.getGroupBalances.mockResolvedValue(
      balanceMap({ 'lp-acct-a': 0, 'lp-acct-b': 0 }) as never,
    )

    const result = await awareness('acct-a')

    expect(result.pairs[0]?.friendLedger).toMatchObject({
      currency: '€',
      currencyCode: 'EUR',
      net: 0,
      projectionComplete: false,
      projectionIssue: 'MISSING_FX_SNAPSHOT',
      settled: null,
    })
  })

  it('returns no pairs for a draft shared expense', async () => {
    setupSharedExpense({ expenseId: null, expense: null })

    await expect(awareness('acct-a')).resolves.toEqual({
      sharedExpenseId: 'shared-1',
      currency: '$',
      currencyCode: 'USD',
      pairs: [],
    })
    expect(prismaMock.group.findMany).not.toHaveBeenCalled()
    expect(mocks.getGroupBalances).not.toHaveBeenCalled()
  })
})
