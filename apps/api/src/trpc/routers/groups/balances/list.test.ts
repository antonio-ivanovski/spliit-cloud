import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getBalancesByCurrency } from '@spliit/domain'

import '../../../../test/mocks'
import {
  toBalanceExpense,
  type BalanceExpenseRow,
} from '../../../../lib/api/selects/balance-expense'
import { prismaMock } from '../../../../test/state'

const getGroupBalanceExpensesMock = vi.hoisted(() => vi.fn())

vi.mock('../../../../lib/api/expenses/queries', () => ({
  getGroupBalanceExpenses: getGroupBalanceExpensesMock,
}))

import { groupsRouter } from '../index'

function makeCaller() {
  return groupsRouter.createCaller({
    auth: {
      session: { id: 'sess-1' },
      user: {
        id: 'acct-self',
        email: 'alice@example.com',
        emailVerified: true,
        name: 'Alice',
      },
    },
  } as never)
}

function makeAnonymousCaller() {
  return groupsRouter.createCaller({ auth: null } as never)
}

function makeSubgroupParticipant(id: string, name: string) {
  return {
    id,
    displayName: name,
    removedAt: null,
    groupMember: {
      account: { id: `acct-${id}`, name, image: null },
    },
    invitations: [],
  }
}

function makeEmailOnlyParticipant(id: string) {
  return {
    id,
    displayName: null,
    removedAt: null,
    groupMember: null,
    invitations: [{ email: 'private@example.com', temporaryName: null }],
  }
}

type BalanceRowInput = {
  id: string
  amount: number
  splitMode?: BalanceExpenseRow['splitMode']
  paidBySplitMode?: BalanceExpenseRow['paidBySplitMode']
  paidByList: BalanceExpenseRow['paidByList']
  paidFor: BalanceExpenseRow['paidFor']
  originalAmount?: number | null
  originalCurrency?: string | null
  conversionRate?: number | null
  conversionSource?: BalanceExpenseRow['conversionSource']
}

function makeBalanceRow(input: BalanceRowInput): BalanceExpenseRow {
  return {
    id: input.id,
    ledgerId: 'ledger-1',
    amount: input.amount,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    expenseDate: new Date('2026-01-01T00:00:00Z'),
    expenseTimeZone: 'UTC',
    categoryId: 'general',
    splitMode: input.splitMode ?? 'EVENLY',
    paidBySplitMode: input.paidBySplitMode ?? 'BY_AMOUNT',
    originalAmount: input.originalAmount ?? null,
    originalCurrency: input.originalCurrency ?? null,
    conversionRate: input.conversionRate ?? null,
    conversionSource: input.conversionSource ?? null,
    paidByList: input.paidByList,
    paidFor: input.paidFor,
    items: [],
    itemizedRemainder: null,
  }
}

function directNetTotals(
  legs: Array<{ from: string; to: string; amount: number }>,
): Record<string, number> {
  const totals: Record<string, number> = {}
  for (const leg of legs) {
    totals[leg.from] = (totals[leg.from] ?? 0) - leg.amount
    totals[leg.to] = (totals[leg.to] ?? 0) + leg.amount
  }
  return totals
}

describe('groups.balances.list participant labels', () => {
  beforeEach(() => {
    getGroupBalanceExpensesMock.mockResolvedValue([
      {
        id: 'expense-1',
        amount: 1000,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        conversionSource: null,
        paidByList: [{ ledgerParticipantId: 'lp-pending', shares: 1 }],
        paidFor: [{ ledgerParticipantId: 'lp-pending', shares: 1 }],
        items: [],
        itemizedRemainder: null,
      },
    ])
    prismaMock.group.findUnique.mockResolvedValue({
      id: 'grp-1',
      ledgerId: 'ledger-1',
      archived: false,
      ledger: { id: 'ledger-1', currency: '$', currencyCode: 'USD' },
    } as never)
    prismaMock.groupMember.findUnique.mockResolvedValue({
      id: 'member-1',
      groupId: 'grp-1',
      accountId: 'acct-self',
      status: 'ACTIVE',
      ledgerParticipant: null,
    } as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-pending',
        displayName: 'raw-ledger-id',
        removedAt: null,
        groupMember: null,
        invitations: [
          {
            email: 'invitee@example.com',
            temporaryName: 'Alex from the trip',
          },
        ],
      },
    ] as never)
  })

  it('returns a pending invitation temporary name instead of its id', async () => {
    const result = await makeCaller().balances.list({ groupId: 'grp-1' })

    expect(result.participants).toEqual([
      { id: 'lp-pending', name: 'Alex from the trip', removed: false },
    ])
    expect(prismaMock.ledgerParticipant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          invitations: expect.objectContaining({
            where: { status: 'PENDING' },
          }),
        }),
      }),
    )
  })

  it('returns subgroup and individual settlement projections from the server', async () => {
    getGroupBalanceExpensesMock.mockResolvedValue([
      {
        id: 'expense-a',
        amount: 100,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        conversionSource: null,
        paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 1 }],
        paidFor: [{ ledgerParticipantId: 'lp-bob', shares: 1 }],
        items: [],
        itemizedRemainder: null,
      },
      {
        id: 'expense-b',
        amount: 100,
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        conversionSource: null,
        paidByList: [{ ledgerParticipantId: 'lp-carol', shares: 1 }],
        paidFor: [{ ledgerParticipantId: 'lp-dave', shares: 1 }],
        items: [],
        itemizedRemainder: null,
      },
    ])
    prismaMock.group.findUnique.mockResolvedValue({
      id: 'grp-1',
      ledgerId: 'ledger-1',
      archived: false,
      subgroupsEnabled: true,
      ledger: { id: 'ledger-1', currency: '$', currencyCode: 'USD' },
    } as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-alice',
        displayName: 'Alice',
        removedAt: null,
        groupMember: null,
        invitations: [],
      },
      {
        id: 'lp-bob',
        displayName: 'Bob',
        removedAt: null,
        groupMember: null,
        invitations: [],
      },
      {
        id: 'lp-carol',
        displayName: 'Carol',
        removedAt: null,
        groupMember: null,
        invitations: [],
      },
      {
        id: 'lp-dave',
        displayName: 'Dave',
        removedAt: null,
        groupMember: null,
        invitations: [],
      },
    ] as never)
    prismaMock.subgroup.findMany.mockResolvedValue([
      {
        id: 'couple-a',
        name: 'Couple A',
        members: [
          { ledgerParticipantId: 'lp-alice' },
          { ledgerParticipantId: 'lp-bob' },
        ],
      },
      {
        id: 'couple-b',
        name: 'Couple B',
        members: [
          { ledgerParticipantId: 'lp-carol' },
          { ledgerParticipantId: 'lp-dave' },
        ],
      },
    ] as never)

    const result = await makeCaller().balances.list({ groupId: 'grp-1' })

    expect(result.settlement.individual).toEqual({
      policy: 'within-subgroups',
      suggestedSettlements: [
        { from: 'lp-bob', to: 'lp-alice', amount: 100 },
        { from: 'lp-dave', to: 'lp-carol', amount: 100 },
      ],
    })
    expect(result.suggestedSettlements).toEqual(
      result.settlement.individual.suggestedSettlements,
    )
    expect(result.settlement.subgroup.units).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'subgroup',
          id: 'couple-a',
          memberIds: ['lp-alice', 'lp-bob'],
          total: 0,
        }),
        expect.objectContaining({
          kind: 'subgroup',
          id: 'couple-b',
          memberIds: ['lp-carol', 'lp-dave'],
          total: 0,
        }),
      ]),
    )
    expect(result.settlement.subgroup.legs).toEqual([])
  })

  it('returns direct pairwise legs when simplified settlements differ from direct', async () => {
    getGroupBalanceExpensesMock.mockResolvedValue([
      makeBalanceRow({
        id: 'expense-a',
        amount: 100,
        paidByList: [{ ledgerParticipantId: 'lp-a', shares: 100 }],
        paidFor: [{ ledgerParticipantId: 'lp-b', shares: 1 }],
      }),
      makeBalanceRow({
        id: 'expense-b',
        amount: 100,
        paidByList: [{ ledgerParticipantId: 'lp-b', shares: 100 }],
        paidFor: [{ ledgerParticipantId: 'lp-c', shares: 1 }],
      }),
    ])
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      makeSubgroupParticipant('lp-a', 'Alice'),
      makeSubgroupParticipant('lp-b', 'Bob'),
      makeSubgroupParticipant('lp-c', 'Carol'),
    ] as never)

    const result = await makeCaller().balances.list({ groupId: 'grp-1' })

    expect(result.suggestedSettlements).toEqual([
      { from: 'lp-c', to: 'lp-a', amount: 100 },
    ])
    expect(result.directSettlements).toEqual([
      { from: 'lp-b', to: 'lp-a', amount: 100 },
      { from: 'lp-c', to: 'lp-b', amount: 100 },
    ])
    expect(result.currencyBalances).toHaveLength(1)
    expect(result.currencyBalances[0]).toMatchObject({
      currencyCode: 'USD',
      directSettlements: [
        { from: 'lp-b', to: 'lp-a', amount: 100 },
        { from: 'lp-c', to: 'lp-b', amount: 100 },
      ],
    })
  })

  it('returns proportional direct legs for multi-payer expenses', async () => {
    getGroupBalanceExpensesMock.mockResolvedValue([
      makeBalanceRow({
        id: 'expense-multi-payer',
        amount: 300,
        paidByList: [
          { ledgerParticipantId: 'lp-a', shares: 100 },
          { ledgerParticipantId: 'lp-b', shares: 200 },
        ],
        paidFor: [{ ledgerParticipantId: 'lp-c', shares: 1 }],
      }),
    ])
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      makeSubgroupParticipant('lp-a', 'Alice'),
      makeSubgroupParticipant('lp-b', 'Bob'),
      makeSubgroupParticipant('lp-c', 'Carol'),
    ] as never)

    const result = await makeCaller().balances.list({ groupId: 'grp-1' })

    expect(result.directSettlements).toEqual([
      { from: 'lp-c', to: 'lp-a', amount: 100 },
      { from: 'lp-c', to: 'lp-b', amount: 200 },
    ])
    expect(result.currencyBalances[0]?.directSettlements).toEqual(
      result.directSettlements,
    )
  })

  it('reduces direct pair obligations with a settlement expense', async () => {
    getGroupBalanceExpensesMock.mockResolvedValue([
      makeBalanceRow({
        id: 'expense-original',
        amount: 100,
        paidByList: [{ ledgerParticipantId: 'lp-a', shares: 100 }],
        paidFor: [{ ledgerParticipantId: 'lp-b', shares: 1 }],
      }),
      makeBalanceRow({
        id: 'expense-settlement',
        amount: 40,
        splitMode: 'BY_AMOUNT',
        paidByList: [{ ledgerParticipantId: 'lp-b', shares: 40 }],
        paidFor: [{ ledgerParticipantId: 'lp-a', shares: 40 }],
      }),
    ])
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      makeSubgroupParticipant('lp-a', 'Alice'),
      makeSubgroupParticipant('lp-b', 'Bob'),
    ] as never)

    const result = await makeCaller().balances.list({ groupId: 'grp-1' })

    expect(result.directSettlements).toEqual([
      { from: 'lp-b', to: 'lp-a', amount: 60 },
    ])
  })

  it('returns native-currency direct legs aligned with getBalancesByCurrency', async () => {
    const rows = [
      makeBalanceRow({
        id: 'expense-usd',
        amount: 9200,
        originalAmount: 10000,
        originalCurrency: 'USD',
        conversionRate: 0.92,
        conversionSource: 'EXCHANGE',
        splitMode: 'EVENLY',
        paidByList: [
          { ledgerParticipantId: 'lp-a', shares: 7000 },
          { ledgerParticipantId: 'lp-b', shares: 3000 },
        ],
        paidFor: [
          { ledgerParticipantId: 'lp-a', shares: 1 },
          { ledgerParticipantId: 'lp-b', shares: 1 },
        ],
      }),
    ]
    getGroupBalanceExpensesMock.mockResolvedValue(rows)
    prismaMock.group.findUnique.mockResolvedValue({
      id: 'grp-1',
      ledgerId: 'ledger-1',
      archived: false,
      subgroupsEnabled: false,
      ledger: { id: 'ledger-1', currency: '€', currencyCode: 'EUR' },
    } as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      makeSubgroupParticipant('lp-a', 'Alice'),
      makeSubgroupParticipant('lp-b', 'Bob'),
    ] as never)

    const result = await makeCaller().balances.list({ groupId: 'grp-1' })

    expect(result.directSettlements).toEqual([
      { from: 'lp-b', to: 'lp-a', amount: 1840 },
    ])
    const usdBucket = result.currencyBalances.find(
      (bucket) => bucket.currencyCode === 'USD',
    )
    expect(usdBucket?.directSettlements).toEqual([
      { from: 'lp-b', to: 'lp-a', amount: 2000 },
    ])
    const nativeBalances = getBalancesByCurrency(
      rows.map(toBalanceExpense),
      'EUR',
    )
    const directNet = directNetTotals(usdBucket?.directSettlements ?? [])
    for (const [id, balance] of Object.entries(nativeBalances.USD ?? {})) {
      expect(directNet[id] ?? 0).toBe(balance.total)
    }
    for (const [id, total] of Object.entries(directNet)) {
      expect(nativeBalances.USD?.[id]?.total ?? 0).toBe(total)
    }
  })

  it('returns direct legs and redacts names for public view-only readers', async () => {
    getGroupBalanceExpensesMock.mockResolvedValue([
      makeBalanceRow({
        id: 'expense-public',
        amount: 500,
        paidByList: [{ ledgerParticipantId: 'lp-a', shares: 500 }],
        paidFor: [{ ledgerParticipantId: 'lp-b', shares: 1 }],
      }),
    ])
    prismaMock.group.findUnique.mockResolvedValue({
      id: 'grp-1',
      ledgerId: 'ledger-1',
      archived: false,
      groupType: 'GROUP',
      publicViewKey: 'view-secret',
      subgroupsEnabled: false,
      ledger: { id: 'ledger-1', currency: '$', currencyCode: 'USD' },
    } as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      makeEmailOnlyParticipant('lp-a'),
      makeSubgroupParticipant('lp-b', 'Bob'),
    ] as never)

    const result = await makeAnonymousCaller().balances.list({
      groupId: 'grp-1',
      viewKey: 'view-secret',
    })

    expect(result.directSettlements).toEqual([
      { from: 'lp-b', to: 'lp-a', amount: 500 },
    ])
    expect(result.participants).toEqual([
      { id: 'lp-a', name: '', removed: false },
      { id: 'lp-b', name: 'Bob', removed: false },
    ])
  })

  it('returns direct legs and redacts names for link-invite token holders', async () => {
    getGroupBalanceExpensesMock.mockResolvedValue([
      makeBalanceRow({
        id: 'expense-link',
        amount: 500,
        paidByList: [{ ledgerParticipantId: 'lp-a', shares: 500 }],
        paidFor: [{ ledgerParticipantId: 'lp-b', shares: 1 }],
      }),
    ])
    prismaMock.group.findUnique.mockResolvedValue({
      id: 'grp-1',
      ledgerId: 'ledger-1',
      archived: false,
      groupType: 'GROUP',
      publicViewKey: null,
      subgroupsEnabled: false,
      ledger: { id: 'ledger-1', currency: '$', currencyCode: 'USD' },
    } as never)
    prismaMock.groupInvitation.findFirst.mockResolvedValue({
      id: 'inv-1',
      role: 'MEMBER',
      type: 'LINK',
      useCount: 0,
      maxUses: null,
    } as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      makeEmailOnlyParticipant('lp-a'),
      makeSubgroupParticipant('lp-b', 'Bob'),
    ] as never)

    const result = await makeAnonymousCaller().balances.list({
      groupId: 'grp-1',
      linkInviteToken: 'tok-123',
    })

    expect(result.directSettlements).toEqual([
      { from: 'lp-b', to: 'lp-a', amount: 500 },
    ])
    expect(result.participants).toEqual([
      { id: 'lp-a', name: '', removed: false },
      { id: 'lp-b', name: 'Bob', removed: false },
    ])
  })
})
