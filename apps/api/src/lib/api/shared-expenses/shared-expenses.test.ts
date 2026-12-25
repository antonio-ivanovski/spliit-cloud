import { beforeEach, describe, expect, it } from 'vitest'

import { getBalances } from '@spliit/domain'

import '../../../test/mocks'
import { prismaMock } from '../../../test/state'
import {
  friendGroupHasActiveSharedExpense,
  friendGroupParticipatesInSharedExpense,
} from './access'
import { getFriendLedgerSharedBalanceExpenses } from './balances'

const date = new Date('2026-01-01T00:00:00.000Z')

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
  participants?: Array<{
    ledgerParticipantId: string
    accountId: string | null
    removedAt: Date | null
  }>
  paidBy?: Array<{ ledgerParticipantId: string; shares: number }>
  paidFor?: Array<{ ledgerParticipantId: string; shares: number }>
  amount?: number
  ledger?: { currency: string; currencyCode: string | null }
}) {
  const amount = overrides?.amount ?? 300
  return {
    id: 'shared-1',
    ledger: overrides?.ledger ?? { currency: '$', currencyCode: 'USD' },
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
})
