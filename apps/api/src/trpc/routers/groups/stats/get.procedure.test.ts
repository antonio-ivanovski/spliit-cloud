import { describe, expect, it } from 'vitest'

import '../../../../test/mocks'
import { prismaMock } from '../../../../test/state'
import { groupsRouter } from '../index'

function makeCaller() {
  return groupsRouter.createCaller({
    auth: {
      session: { id: 'sess-1' },
      user: {
        id: 'acct-a',
        email: 'alice@example.com',
        emailVerified: true,
        name: 'Alice',
      },
    },
  } as never)
}

function sharedExpenseRow(overrides: { id?: string; amount?: number } = {}) {
  const date = new Date('2026-07-01T00:00:00.000Z')
  const id = overrides.id ?? 'shared-1'
  const amount = overrides.amount ?? 3000
  return {
    id,
    expenseId: id,
    fxSnapshots: null,
    ledger: { currency: '$', currencyCode: 'USD' },
    participants: [
      {
        ledgerParticipantId: 'sp-a',
        accountId: 'acct-a',
        removedAt: null,
        pendingFriendGroupId: null,
        account: { id: 'acct-a', name: 'Alice', image: null },
        ledgerParticipant: { displayName: null },
      },
      {
        ledgerParticipantId: 'sp-b',
        accountId: 'acct-b',
        removedAt: null,
        pendingFriendGroupId: null,
        account: { id: 'acct-b', name: 'Bob', image: null },
        ledgerParticipant: { displayName: null },
      },
    ],
    expense: {
      id,
      ledgerId: 'ledger-shared',
      title: 'Shared dinner',
      amount,
      createdAt: date,
      expenseDate: date,
      expenseTimeZone: 'UTC',
      categoryId: 'dining-out',
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      originalAmount: null,
      originalCurrency: null,
      conversionRate: null,
      conversionSource: null,
      paidByList: [{ ledgerParticipantId: 'sp-a', shares: amount }],
      paidFor: [
        { ledgerParticipantId: 'sp-a', shares: 1 },
        { ledgerParticipantId: 'sp-b', shares: 1 },
      ],
      items: [],
      itemizedRemainder: null,
    },
  }
}

function setupGroup(viewerAccountId: 'acct-a' | 'acct-b' = 'acct-a') {
  prismaMock.group.findUnique.mockResolvedValue({
    id: 'grp-pair',
    groupType: 'FRIEND',
    ledgerId: 'ledger-pair',
    ledger: {
      id: 'ledger-pair',
      currency: '$',
      currencyCode: 'USD',
    },
  } as never)
  prismaMock.groupMember.findUnique.mockResolvedValue({
    accountId: viewerAccountId,
    status: 'ACTIVE',
    ledgerParticipant: {
      id: viewerAccountId === 'acct-a' ? 'lp-a' : 'lp-b',
    },
  } as never)
  prismaMock.groupMember.findMany.mockResolvedValue([
    { accountId: 'acct-a', ledgerParticipant: { id: 'lp-a' } },
    { accountId: 'acct-b', ledgerParticipant: { id: 'lp-b' } },
  ] as never)
  prismaMock.expense.findMany.mockResolvedValue([] as never)
  prismaMock.ledgerParticipant.findMany.mockResolvedValue([
    {
      id: 'lp-a',
      displayName: null,
      removedAt: null,
      groupMember: { account: { id: 'acct-a', name: 'Alice', image: null } },
      invitations: [],
    },
    {
      id: 'lp-b',
      displayName: null,
      removedAt: null,
      groupMember: { account: { id: 'acct-b', name: 'Bob', image: null } },
      invitations: [],
    },
  ] as never)
}

describe('groups.stats.get shared spending', () => {
  it('includes real shared spending in totals and dashboard without synthetic rows', async () => {
    setupGroup()
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      sharedExpenseRow(),
    ] as never)

    const result = await makeCaller().stats.get({
      groupId: 'grp-pair',
      period: 'LATEST_ACTIVITY',
    })

    expect(result).toMatchObject({
      totalGroupSpendings: 3000,
      totalParticipantSpendings: 3000,
      totalParticipantShare: 1500,
      activeParticipantId: 'lp-a',
    })
    expect(result.dashboard.lifetimeTotal).toBe(3000)
    expect(result.dashboard.period?.total).toBe(3000)
    expect(result.dashboard.period?.expenseCount).toBe(1)
    expect(result.dashboard.participants).toEqual([
      expect.objectContaining({
        participantId: 'lp-a',
        amount: 1500,
        paid: 3000,
      }),
      expect.objectContaining({ participantId: 'lp-b', amount: 1500, paid: 0 }),
    ])
  })

  it('includes signed shared refunds in totals and dashboard', async () => {
    setupGroup()
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      sharedExpenseRow({ id: 'shared-refund', amount: -3000 }),
    ] as never)

    const result = await makeCaller().stats.get({
      groupId: 'grp-pair',
      period: 'LATEST_ACTIVITY',
    })

    expect(result).toMatchObject({
      totalGroupSpendings: -3000,
      totalParticipantSpendings: -3000,
      totalParticipantShare: -1500,
      activeParticipantId: 'lp-a',
    })
    expect(result.dashboard.lifetimeTotal).toBe(-3000)
    expect(result.dashboard.period?.total).toBe(-3000)
    expect(result.dashboard.period?.expenseCount).toBe(1)
    expect(result.dashboard.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          participantId: 'lp-a',
          amount: -1500,
          paid: -3000,
        }),
        expect.objectContaining({
          participantId: 'lp-b',
          amount: -1500,
          paid: 0,
        }),
      ]),
    )
  })

  it('does not count shared expenses that do not involve both active group members', async () => {
    setupGroup('acct-b')
    const outsider = sharedExpenseRow()
    outsider.participants = [
      outsider.participants[0]!,
      {
        ...outsider.participants[1]!,
        ledgerParticipantId: 'sp-c',
        accountId: 'acct-c',
        account: { id: 'acct-c', name: 'Carol', image: null },
      },
    ]
    outsider.expense.paidByList = [
      { ledgerParticipantId: 'sp-a', shares: 3000 },
    ]
    outsider.expense.paidFor = [
      { ledgerParticipantId: 'sp-a', shares: 1 },
      { ledgerParticipantId: 'sp-c', shares: 1 },
    ]
    prismaMock.sharedExpense.findMany.mockResolvedValue([outsider] as never)

    const result = await makeCaller().stats.get({
      groupId: 'grp-pair',
      period: 'LATEST_ACTIVITY',
    })

    expect(result.totalGroupSpendings).toBe(0)
    expect(result.dashboard.lifetimeTotal).toBe(0)
  })

  it('replaces legacy pending invite emails in stats participant names', async () => {
    const legacyEmail = 'legacy-pending-stats@test.example'
    const pendingRow = sharedExpenseRow()
    pendingRow.participants = [
      pendingRow.participants[0]!,
      {
        ledgerParticipantId: 'sp-pending',
        accountId: null,
        removedAt: null,
        pendingFriendGroupId: 'grp-pending',
        account: null,
        ledgerParticipant: { displayName: legacyEmail },
      },
    ] as never
    pendingRow.expense.paidFor = [
      { ledgerParticipantId: 'sp-a', shares: 1 },
      { ledgerParticipantId: 'sp-pending', shares: 1 },
    ]

    prismaMock.group.findUnique.mockResolvedValue({
      id: 'grp-pending',
      groupType: 'FRIEND',
      ledgerId: 'ledger-pending',
      ledger: {
        id: 'ledger-pending',
        currency: '$',
        currencyCode: 'USD',
      },
    } as never)
    prismaMock.groupMember.findUnique.mockResolvedValue({
      accountId: 'acct-a',
      status: 'ACTIVE',
      ledgerParticipant: { id: 'lp-a' },
    } as never)
    prismaMock.groupMember.findMany.mockResolvedValue([
      { accountId: 'acct-a', ledgerParticipant: { id: 'lp-a' } },
    ] as never)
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
    prismaMock.expense.findMany.mockResolvedValue([] as never)
    prismaMock.sharedExpense.findMany.mockResolvedValue([pendingRow] as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-a',
        displayName: null,
        removedAt: null,
        groupMember: { account: { id: 'acct-a', name: 'Alice', image: null } },
        invitations: [],
      },
      {
        id: 'sp-pending',
        displayName: legacyEmail,
        removedAt: null,
        groupMember: null,
        invitations: [],
      },
    ] as never)

    const result = await makeCaller().stats.get({
      groupId: 'grp-pending',
      period: 'LATEST_ACTIVITY',
    })

    expect(
      result.dashboard.participants.find(
        (participant) => participant.participantId === 'sp-pending',
      ),
    ).toMatchObject({
      name: 'Pending invite',
      account: null,
    })
    expect(JSON.stringify(result)).not.toContain(legacyEmail)
  })
})
