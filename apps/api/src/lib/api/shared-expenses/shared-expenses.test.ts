import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getBalances } from '@spliit/domain'

import '../../../test/mocks'
import { prismaMock } from '../../../test/state'
import { clearCurrencyRateCache } from '../../currency-rates'
import type { FiatFetchImpl } from '../../fiat-rates'
import {
  friendGroupHasActiveSharedExpense,
  friendGroupParticipatesInSharedExpense,
  friendPairKey,
  reconcileSharedExpensePendingAcceptance,
} from './access'
import { listSharedExpenses } from './all-expenses'
import { getFriendLedgerSharedBalanceExpenses } from './balances'

const date = new Date('2026-01-01T00:00:00.000Z')

function storedFxSnapshots(
  from: { currency: string; currencyCode: string | null },
  to: { currency: string; currencyCode: string | null },
  rate: number,
) {
  return {
    version: 1,
    snapshots: [
      {
        from,
        to,
        rate,
        source: 'CUSTOM',
        lookupDate: '2026-01-01',
        asOfDate: '2026-01-01',
      },
    ],
  }
}

function friendGroup() {
  return {
    id: 'grp-pair',
    groupType: 'FRIEND',
    ledgerId: 'ledger-pair',
    ledger: { currency: '$', currencyCode: 'USD' },
    members: [
      { accountId: 'acct-a', ledgerParticipant: { id: 'lp-a' } },
      { accountId: 'acct-b', ledgerParticipant: { id: 'lp-b' } },
    ],
  }
}

function sharedExpenseRow(overrides?: {
  id?: string
  participants?: Array<{
    ledgerParticipantId: string
    accountId: string | null
    removedAt: Date | null
    pendingFriendGroupId?: string | null
  }>
  paidBy?: Array<{ ledgerParticipantId: string; shares: number }>
  paidFor?: Array<{ ledgerParticipantId: string; shares: number }>
  amount?: number
  ledger?: { currency: string; currencyCode: string | null }
  fxSnapshots?: unknown
}) {
  const amount = overrides?.amount ?? 300
  return {
    id: overrides?.id ?? 'shared-1',
    ledger: overrides?.ledger ?? { currency: '$', currencyCode: 'USD' },
    fxSnapshots: overrides?.fxSnapshots ?? null,
    participants: overrides?.participants ?? [
      { ledgerParticipantId: 'sp-a', accountId: 'acct-a', removedAt: null },
      { ledgerParticipantId: 'sp-b', accountId: 'acct-b', removedAt: null },
    ],
    expense: {
      id: 'exp-1',
      ledgerId: 'ledger-shared',
      createdAt: date,
      expenseDate: date,
      expenseTimeZone: 'UTC',
      categoryId: 'general',
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      originalAmount: null,
      originalCurrency: null,
      conversionRate: null,
      conversionSource: null,
      amount,
      paidByList: overrides?.paidBy ?? [
        { ledgerParticipantId: 'sp-a', shares: amount },
      ],
      paidFor: overrides?.paidFor ?? [
        { ledgerParticipantId: 'sp-a', shares: 1 },
        { ledgerParticipantId: 'sp-b', shares: 1 },
      ],
      items: [],
      itemizedRemainder: null,
    },
  }
}

describe('getFriendLedgerSharedBalanceExpenses', () => {
  beforeEach(() => {
    prismaMock.group.findUnique.mockResolvedValue(friendGroup() as never)
  })

  it('derives a synthetic pair obligation in the pair ledger participant ids', async () => {
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      sharedExpenseRow(),
    ] as never)

    const synthetic = await getFriendLedgerSharedBalanceExpenses(
      'grp-pair',
      'ledger-pair',
    )

    expect(synthetic).toHaveLength(1)
    expect(synthetic[0]).toMatchObject({
      amount: 150,
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: { id: 'lp-a' }, shares: 150 }],
      paidFor: [{ participant: { id: 'lp-b' }, shares: 1 }],
    })
    const balances = getBalances(synthetic)
    expect(balances['lp-a']?.total).toBe(150)
    expect(balances['lp-b']?.total).toBe(-150)
  })

  it('ignores edges that do not connect the friend pair', async () => {
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      sharedExpenseRow({
        participants: [
          { ledgerParticipantId: 'sp-a', accountId: 'acct-a', removedAt: null },
          { ledgerParticipantId: 'sp-b', accountId: 'acct-b', removedAt: null },
          { ledgerParticipantId: 'sp-c', accountId: 'acct-c', removedAt: null },
        ],
        paidBy: [{ ledgerParticipantId: 'sp-c', shares: 300 }],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-b', shares: 1 },
          { ledgerParticipantId: 'sp-c', shares: 1 },
        ],
      }),
    ] as never)

    await expect(
      getFriendLedgerSharedBalanceExpenses('grp-pair', 'ledger-pair'),
    ).resolves.toEqual([])
  })

  it('projects mixed-currency obligations through the frozen per-destination snapshot', async () => {
    prismaMock.group.findUnique.mockResolvedValue({
      ...friendGroup(),
      ledger: { currency: '€', currencyCode: 'EUR' },
    } as never)
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      sharedExpenseRow({
        ledger: { currency: '$', currencyCode: 'USD' },
        fxSnapshots: storedFxSnapshots(
          { currency: '$', currencyCode: 'USD' },
          { currency: '€', currencyCode: 'EUR' },
          0.5,
        ),
      }),
    ] as never)

    const synthetic = await getFriendLedgerSharedBalanceExpenses(
      'grp-pair',
      'ledger-pair',
    )

    expect(synthetic).toHaveLength(1)
    expect(synthetic[0]).toMatchObject({
      amount: 75,
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: { id: 'lp-a' }, shares: 75 }],
      paidFor: [{ participant: { id: 'lp-b' }, shares: 1 }],
    })
    const balances = getBalances(synthetic)
    expect(balances['lp-a']?.total).toBe(75)
    expect(balances['lp-b']?.total).toBe(-75)
  })

  it('projects only inviter-pending obligations onto a pending friend group ledger', async () => {
    const groupLedger = { currency: '£', currencyCode: 'GBP' }
    const participants = [
      {
        ledgerParticipantId: 'sp-inviter',
        accountId: 'acct-inviter',
        removedAt: null,
      },
      {
        ledgerParticipantId: 'sp-pending',
        accountId: null,
        removedAt: null,
        pendingFriendGroupId: 'grp-pending',
      },
      {
        ledgerParticipantId: 'sp-third',
        accountId: 'acct-third',
        removedAt: null,
      },
    ]
    const fxSnapshots = storedFxSnapshots(
      { currency: '$', currencyCode: 'USD' },
      groupLedger,
      0.8,
    )
    prismaMock.group.findUnique.mockResolvedValue({
      id: 'grp-pending',
      groupType: 'FRIEND',
      ledgerId: 'ledger-pending',
      friendPairKey: null,
      ledger: groupLedger,
      members: [
        {
          accountId: 'acct-inviter',
          ledgerParticipant: { id: 'lp-inviter' },
        },
      ],
      invitations: [{ id: 'inv-1', ledgerParticipantId: 'lp-pending' }],
    } as never)
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      // Third party paid for the pending participant: no inviter-pending leg.
      sharedExpenseRow({
        id: 'shared-third-party',
        participants,
        amount: 1000,
        paidBy: [{ ledgerParticipantId: 'sp-third', shares: 1000 }],
        paidFor: [{ ledgerParticipantId: 'sp-pending', shares: 1 }],
        fxSnapshots,
      }),
      // Inviter paid for the pending participant: projects onto pending group.
      sharedExpenseRow({
        id: 'shared-inviter',
        participants,
        amount: 1000,
        paidBy: [{ ledgerParticipantId: 'sp-inviter', shares: 1000 }],
        paidFor: [{ ledgerParticipantId: 'sp-pending', shares: 1 }],
        fxSnapshots,
      }),
    ] as never)

    const synthetic = await getFriendLedgerSharedBalanceExpenses(
      'grp-pending',
      'ledger-pending',
    )

    expect(synthetic).toHaveLength(1)
    expect(synthetic[0]).toMatchObject({
      id: 'shared:shared-inviter:sp-pending:sp-inviter',
      amount: 800,
      paidByList: [{ participant: { id: 'lp-inviter' }, shares: 800 }],
      paidFor: [{ participant: { id: 'lp-pending' }, shares: 1 }],
    })
    const balances = getBalances(synthetic)
    expect(balances['lp-inviter']?.total).toBe(800)
    expect(balances['lp-pending']?.total).toBe(-800)
  })

  it('ignores removed/deleted participants and non-canonical drafts', async () => {
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      sharedExpenseRow({
        participants: [
          { ledgerParticipantId: 'sp-a', accountId: 'acct-a', removedAt: null },
          { ledgerParticipantId: 'sp-b', accountId: null, removedAt: date },
        ],
      }),
    ] as never)

    await expect(
      getFriendLedgerSharedBalanceExpenses('grp-pair', 'ledger-pair'),
    ).resolves.toEqual([])
    expect(prismaMock.sharedExpense.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          expenseId: { not: null },
        }),
      }),
    )
  })

  it('ignores shared expenses whose ledger currency differs from the pair ledger', async () => {
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      sharedExpenseRow({
        ledger: { currency: '€', currencyCode: 'EUR' },
      }),
    ] as never)

    await expect(
      getFriendLedgerSharedBalanceExpenses('grp-pair', 'ledger-pair'),
    ).resolves.toEqual([])
  })

  it('returns no synthetic rows for non-FRIEND groups', async () => {
    prismaMock.group.findUnique.mockResolvedValue({
      id: 'grp-normal',
      groupType: 'GROUP',
      ledgerId: 'ledger-normal',
      ledger: { currency: '$', currencyCode: 'USD' },
      members: friendGroup().members,
    } as never)

    await expect(
      getFriendLedgerSharedBalanceExpenses('grp-normal', 'ledger-normal'),
    ).resolves.toEqual([])
    expect(prismaMock.sharedExpense.findMany).not.toHaveBeenCalled()
  })
})

describe('friendGroupParticipatesInSharedExpense', () => {
  it('only checks FRIEND groups', async () => {
    prismaMock.group.findUnique.mockResolvedValue({
      groupType: 'GROUP',
      members: [{ accountId: 'acct-a' }, { accountId: 'acct-b' }],
    } as never)
    await expect(
      friendGroupParticipatesInSharedExpense(prismaMock, 'grp-normal'),
    ).resolves.toBe(false)
    expect(prismaMock.sharedExpense.findFirst).not.toHaveBeenCalled()
  })

  it('matches drafts and zero-obligation canonical participation without obligation checks', async () => {
    prismaMock.group.findUnique.mockResolvedValue({
      groupType: 'FRIEND',
      members: [{ accountId: 'acct-a' }, { accountId: 'acct-b' }],
    } as never)
    prismaMock.sharedExpense.findFirst.mockResolvedValue({
      id: 'draft-shared',
    } as never)

    await expect(
      friendGroupParticipatesInSharedExpense(prismaMock, 'grp-pair'),
    ).resolves.toBe(true)
    const query = prismaMock.sharedExpense.findFirst.mock.calls[0]?.[0]
    expect(query?.where).toEqual({
      AND: [
        { participants: { some: { accountId: 'acct-a', removedAt: null } } },
        { participants: { some: { accountId: 'acct-b', removedAt: null } } },
      ],
    })
    expect(query?.where).not.toHaveProperty('expenseId')
  })

  it('blocks currency changes for a pending inviter-to-pending group carrying a shared participant', async () => {
    prismaMock.group.findUnique.mockResolvedValue({
      groupType: 'FRIEND',
      members: [{ accountId: 'acct-inviter' }],
    } as never)
    prismaMock.sharedExpense.findFirst.mockResolvedValue({
      id: 'shared-pending',
    } as never)

    await expect(
      friendGroupParticipatesInSharedExpense(prismaMock, 'grp-pending'),
    ).resolves.toBe(true)
    const query = prismaMock.sharedExpense.findFirst.mock.calls[0]?.[0]
    expect(query?.where).toMatchObject({
      AND: expect.arrayContaining([
        {
          participants: {
            some: { pendingFriendGroupId: 'grp-pending', removedAt: null },
          },
        },
      ]),
    })
  })
})

describe('friendGroupHasActiveSharedExpense', () => {
  it('only checks FRIEND groups and detects a nonzero obligation for the pair', async () => {
    prismaMock.group.findUnique.mockResolvedValue({
      groupType: 'GROUP',
      members: [{ accountId: 'acct-a' }, { accountId: 'acct-b' }],
    } as never)
    await expect(
      friendGroupHasActiveSharedExpense(prismaMock, 'grp-normal'),
    ).resolves.toBe(false)
    expect(prismaMock.sharedExpense.findMany).not.toHaveBeenCalled()

    prismaMock.group.findUnique.mockResolvedValue({
      groupType: 'FRIEND',
      members: [{ accountId: 'acct-a' }, { accountId: 'acct-b' }],
    } as never)
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      sharedExpenseRow(),
    ] as never)
    await expect(
      friendGroupHasActiveSharedExpense(prismaMock, 'grp-pair'),
    ).resolves.toBe(true)
    expect(prismaMock.sharedExpense.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          expenseId: { not: null },
        }),
      }),
    )
  })

  it('allows deleting a pair whose canonical shared expenses carry zero obligation for it', async () => {
    prismaMock.group.findUnique.mockResolvedValue({
      groupType: 'FRIEND',
      members: [{ accountId: 'acct-a' }, { accountId: 'acct-b' }],
    } as never)
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      sharedExpenseRow({
        participants: [
          { ledgerParticipantId: 'sp-a', accountId: 'acct-a', removedAt: null },
          { ledgerParticipantId: 'sp-b', accountId: 'acct-b', removedAt: null },
          { ledgerParticipantId: 'sp-c', accountId: 'acct-c', removedAt: null },
        ],
        paidBy: [{ ledgerParticipantId: 'sp-c', shares: 300 }],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-b', shares: 1 },
        ],
      }),
    ] as never)
    await expect(
      friendGroupHasActiveSharedExpense(prismaMock, 'grp-pair'),
    ).resolves.toBe(false)
  })

  it('detects only inviter-pending obligations for a pending friend group', async () => {
    prismaMock.group.findUnique.mockResolvedValue({
      groupType: 'FRIEND',
      members: [{ accountId: 'acct-inviter' }],
    } as never)
    const participants = [
      {
        ledgerParticipantId: 'sp-inviter',
        accountId: 'acct-inviter',
        removedAt: null,
      },
      {
        ledgerParticipantId: 'sp-pending',
        accountId: null,
        removedAt: null,
        pendingFriendGroupId: 'grp-pending',
      },
      {
        ledgerParticipantId: 'sp-third',
        accountId: 'acct-third',
        removedAt: null,
      },
    ]
    // Third party paid for pending: the pending group projects no such leg.
    prismaMock.sharedExpense.findMany.mockResolvedValueOnce([
      sharedExpenseRow({
        participants,
        amount: 1000,
        paidBy: [{ ledgerParticipantId: 'sp-third', shares: 1000 }],
        paidFor: [{ ledgerParticipantId: 'sp-pending', shares: 1 }],
      }),
    ] as never)
    await expect(
      friendGroupHasActiveSharedExpense(prismaMock, 'grp-pending'),
    ).resolves.toBe(false)

    prismaMock.sharedExpense.findMany.mockResolvedValueOnce([
      sharedExpenseRow({
        participants,
        amount: 1000,
        paidBy: [{ ledgerParticipantId: 'sp-inviter', shares: 1000 }],
        paidFor: [{ ledgerParticipantId: 'sp-pending', shares: 1 }],
      }),
    ] as never)
    await expect(
      friendGroupHasActiveSharedExpense(prismaMock, 'grp-pending'),
    ).resolves.toBe(true)
  })
})

describe('reconcileSharedExpensePendingAcceptance', () => {
  beforeEach(() => {
    clearCurrencyRateCache()
  })

  function setupPendingAcceptance(rate = 0.9) {
    const pendingGroupId = 'grp-pending'
    const acceptedAccountId = 'acct-accepted'
    const sharedExpenseId = 'shared-accept'
    const pairKey = friendPairKey('acct-accepted', 'acct-inviter')

    const fixture = sharedExpenseRow({
      id: sharedExpenseId,
      amount: 1000,
      paidBy: [{ ledgerParticipantId: 'sp-inviter', shares: 1000 }],
      paidFor: [
        { ledgerParticipantId: 'sp-inviter', shares: 1 },
        { ledgerParticipantId: 'sp-accepted', shares: 1 },
      ],
    })
    prismaMock.sharedExpenseParticipant.findMany.mockResolvedValue([
      { id: 'sep-accepted', sharedExpenseId },
    ] as never)
    prismaMock.sharedExpenseParticipant.updateMany.mockResolvedValue({
      count: 1,
    } as never)
    let storedFxSnapshots: unknown = null
    const loadedSharedExpense = {
      id: sharedExpenseId,
      ledgerId: 'ledger-shared',
      ledger: { currency: '$', currencyCode: 'USD' },
      participants: [
        {
          ledgerParticipantId: 'sp-inviter',
          accountId: 'acct-inviter',
          removedAt: null,
          pendingFriendGroupId: null,
        },
        {
          ledgerParticipantId: 'sp-accepted',
          accountId: acceptedAccountId,
          removedAt: null,
          pendingFriendGroupId: null,
        },
      ],
      expense: fixture.expense,
    }
    prismaMock.sharedExpense.findUnique.mockImplementation((async () => ({
      ...loadedSharedExpense,
      fxSnapshots: storedFxSnapshots,
    })) as never)
    prismaMock.group.findMany.mockResolvedValue([
      {
        friendPairKey: pairKey,
        ledger: { currency: '€', currencyCode: 'EUR' },
      },
    ] as never)
    const fullPairGroup = {
      id: 'grp-pair',
      ledgerId: 'ledger-pair',
      archived: false,
      scheduledDeletionAt: null,
      ledger: { currency: '€', currencyCode: 'EUR' },
      members: [
        {
          accountId: 'acct-inviter',
          ledgerParticipant: { id: 'pair-lp-inviter' },
        },
        {
          accountId: acceptedAccountId,
          ledgerParticipant: { id: 'pair-lp-accepted' },
        },
      ],
    }
    prismaMock.group.findFirst.mockImplementation(((args: {
      select?: Record<string, unknown>
    }) => {
      if (args.select && 'ledger' in args.select) {
        return Promise.resolve(fullPairGroup)
      }
      return Promise.resolve({ id: fullPairGroup.id })
    }) as never)
    prismaMock.group.updateMany.mockResolvedValue({ count: 1 } as never)
    prismaMock.sharedExpense.update.mockImplementation((async (args: {
      data?: { fxSnapshots?: unknown }
    }) => {
      if (args.data?.fxSnapshots !== undefined) {
        storedFxSnapshots = args.data.fxSnapshots
      }
      return { id: sharedExpenseId }
    }) as never)
    const fetchMock = vi.fn(
      async (date: string, base: string, quotes?: string[]) => ({
        base,
        date,
        rates: Object.fromEntries((quotes ?? []).map((quote) => [quote, rate])),
      }),
    )
    return {
      pendingGroupId,
      acceptedAccountId,
      sharedExpenseId,
      fetchMock,
    }
  }

  it('relinks pending participants, freezes new destination FX and reconciles mixed pair ledgers', async () => {
    const { pendingGroupId, acceptedAccountId, sharedExpenseId, fetchMock } =
      setupPendingAcceptance()

    const result = await reconcileSharedExpensePendingAcceptance({
      tx: prismaMock as never,
      pendingFriendGroupId: pendingGroupId,
      acceptedAccountId,
      fx: { fetchImpl: fetchMock as unknown as FiatFetchImpl },
    })

    expect(result).toEqual({
      sharedExpenseIds: [sharedExpenseId],
      groupIds: ['grp-pair'],
      relinkedParticipants: 1,
    })
    expect(prismaMock.sharedExpenseParticipant.updateMany).toHaveBeenCalledWith(
      {
        where: {
          id: { in: ['sep-accepted'] },
          pendingFriendGroupId: pendingGroupId,
          removedAt: null,
        },
        data: { accountId: acceptedAccountId, pendingFriendGroupId: null },
      },
    )
    expect(fetchMock).toHaveBeenCalledWith('2026-01-01', 'USD', ['EUR'])
    const expenseUpdate = prismaMock.sharedExpense.update.mock.calls[0]?.[0]
    expect(expenseUpdate?.data).toMatchObject({
      fxSnapshots: {
        version: 1,
        snapshots: [
          expect.objectContaining({
            from: { currency: '$', currencyCode: 'USD' },
            to: { currency: '€', currencyCode: 'EUR' },
            rate: 0.9,
            source: 'EXCHANGE',
            lookupDate: '2026-01-01',
          }),
        ],
      },
    })
    expect(prismaMock.group.updateMany).toHaveBeenCalledWith({
      where: { id: 'grp-pair' },
      data: { offlineContentRevision: { increment: 1 } },
    })
  })

  it('rejects pending acceptance when a new pair conversion would overflow', async () => {
    const { pendingGroupId, acceptedAccountId, fetchMock } =
      setupPendingAcceptance(1e15)

    await expect(
      reconcileSharedExpensePendingAcceptance({
        tx: prismaMock as never,
        pendingFriendGroupId: pendingGroupId,
        acceptedAccountId,
        fx: { fetchImpl: fetchMock as unknown as FiatFetchImpl },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(prismaMock.sharedExpense.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.group.updateMany).not.toHaveBeenCalled()
  })
})

describe('listSharedExpenses', () => {
  it('only exposes pending friend group ids owned by the caller', async () => {
    prismaMock.groupMember.findMany.mockResolvedValue([
      { groupId: 'grp-mine' },
    ] as never)
    prismaMock.group.findMany.mockResolvedValue([] as never)
    const participants = [
      {
        ledgerParticipantId: 'lp-a',
        accountId: 'acct-a',
        removedAt: null,
        pendingFriendGroupId: null,
        account: { id: 'acct-a', name: 'Alice', image: null },
        ledgerParticipant: { displayName: null },
      },
      {
        ledgerParticipantId: 'lp-b',
        accountId: 'acct-b',
        removedAt: null,
        pendingFriendGroupId: null,
        account: { id: 'acct-b', name: 'Bob', image: null },
        ledgerParticipant: { displayName: null },
      },
      {
        ledgerParticipantId: 'lp-own-pending',
        accountId: null,
        removedAt: null,
        pendingFriendGroupId: 'grp-mine',
        account: null,
        ledgerParticipant: { displayName: 'My pending friend' },
      },
      {
        ledgerParticipantId: 'lp-foreign-pending',
        accountId: null,
        removedAt: null,
        pendingFriendGroupId: 'grp-foreign',
        account: null,
        ledgerParticipant: { displayName: 'Foreign pending friend' },
      },
    ]
    prismaMock.expense.findMany.mockResolvedValue([
      {
        id: 'exp-1',
        ledgerId: 'ledger-shared',
        title: 'Shared dinner',
        amount: 400,
        createdAt: date,
        expenseDate: date,
        expenseTimeZone: 'UTC',
        categoryId: 'general',
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        conversionSource: null,
        paidByList: [{ ledgerParticipantId: 'lp-a', shares: 400 }],
        paidFor: participants.map((participant) => ({
          ledgerParticipantId: participant.ledgerParticipantId,
          shares: 1,
        })),
        items: [],
        itemizedRemainder: null,
        sharedExpense: {
          id: 'shared-1',
          ledger: { currency: '$', currencyCode: 'USD' },
          participants,
        },
      },
    ] as never)

    const result = await listSharedExpenses({ accountId: 'acct-a' })
    const shared = result.sharedExpenses[0]!

    expect(
      shared.participants.map((participant) => [
        participant.id,
        participant.pendingFriendGroupId,
      ]),
    ).toEqual([
      ['lp-a', null],
      ['lp-b', null],
      ['lp-own-pending', 'grp-mine'],
      ['lp-foreign-pending', null],
    ])
    expect(
      shared.paidFor.map((share) => [
        share.ledgerParticipant.id,
        share.ledgerParticipant.pendingFriendGroupId,
      ]),
    ).toEqual([
      ['lp-a', null],
      ['lp-b', null],
      ['lp-own-pending', 'grp-mine'],
      ['lp-foreign-pending', null],
    ])
    expect(JSON.stringify(result)).not.toContain('grp-foreign')
    expect(
      shared.participants.find((p) => p.id === 'lp-own-pending'),
    ).toMatchObject({
      pending: true,
      pendingFriendGroupId: 'grp-mine',
    })
  })
})
