import { beforeEach, describe, expect, it, vi } from 'vitest'

import '../../test/mocks'
import { prismaMock } from '../../test/state'
import { restoreArchivedFriendLedgerOnReuse } from './friend-ledger-lifecycle'
import {
  cancelGroupDeletion,
  finalizeDueGroupDeletion,
  scheduleGroupDeletion,
} from './group-deletion'

const { planGroupDeletionNotificationsMock } = vi.hoisted(() => ({
  planGroupDeletionNotificationsMock: vi.fn(async () => [] as string[]),
}))

vi.mock('../notifications/group-deletion', () => ({
  planGroupDeletionNotifications: planGroupDeletionNotificationsMock,
}))

vi.mock('../webhooks/planner', () => ({
  hasEligibleWebhookEndpoints: vi.fn(async () => false),
  planExpenseBatchWebhook: vi.fn(async () => null),
}))

const NOW = new Date('2026-12-25T12:00:00.000Z')
const GROUP_ID = 'grp-friend-shared'
const LEDGER_ID = 'ledger-pair'
const PAIR_KEY = 'acct-a:acct-b'

function groupRow(overrides: Record<string, unknown> = {}) {
  return {
    id: GROUP_ID,
    ledgerId: LEDGER_ID,
    friendPairKey: PAIR_KEY,
    groupType: 'FRIEND',
    archived: false,
    scheduledDeletionAt: null,
    deletionRequestedAt: null,
    deletionRequestedById: null,
    name: 'Friend',
    ledger: { currency: '$', currencyCode: 'USD' },
    members: [
      { accountId: 'acct-a', ledgerParticipant: { id: 'lp-a' } },
      { accountId: 'acct-b', ledgerParticipant: { id: 'lp-b' } },
    ],
    invitations: [],
    ...overrides,
  }
}

const sharedExpenseRow = {
  id: 'shared-1',
  ledger: { currency: '$', currencyCode: 'USD' },
  fxSnapshots: null,
  participants: [
    { ledgerParticipantId: 'sp-a', accountId: 'acct-a', removedAt: null },
    { ledgerParticipantId: 'sp-b', accountId: 'acct-b', removedAt: null },
  ],
  expense: {
    id: 'shared-exp-1',
    ledgerId: 'ledger-shared',
    createdAt: NOW,
    expenseDate: NOW,
    expenseTimeZone: 'UTC',
    categoryId: 'general',
    splitMode: 'EVENLY',
    paidBySplitMode: 'BY_AMOUNT',
    originalAmount: null,
    originalCurrency: null,
    conversionRate: null,
    conversionSource: null,
    amount: 1000,
    paidByList: [{ ledgerParticipantId: 'sp-a', shares: 1000 }],
    paidFor: [
      { ledgerParticipantId: 'sp-a', shares: 1 },
      { ledgerParticipantId: 'sp-b', shares: 1 },
    ],
    items: [],
    itemizedRemainder: null,
  },
}

const nativeSettlementRow = {
  id: 'native-settlement',
  ledgerId: LEDGER_ID,
  createdAt: NOW,
  expenseDate: NOW,
  expenseTimeZone: 'UTC',
  categoryId: 'settlement',
  splitMode: 'EVENLY',
  paidBySplitMode: 'BY_AMOUNT',
  originalAmount: null,
  originalCurrency: null,
  conversionRate: null,
  conversionSource: null,
  amount: 500,
  paidByList: [{ ledgerParticipantId: 'lp-b', shares: 500 }],
  paidFor: [{ ledgerParticipantId: 'lp-a', shares: 1 }],
  items: [],
  itemizedRemainder: null,
}

function mockFriendLedger(args: {
  hasSharedHistory: boolean
  settled: boolean
  scheduledDeletionAt?: Date | null
  archived?: boolean
}) {
  const { hasSharedHistory, settled } = args
  prismaMock.group.findUnique.mockResolvedValue(
    groupRow({
      scheduledDeletionAt: args.scheduledDeletionAt ?? null,
      archived: args.archived ?? false,
    }) as never,
  )
  prismaMock.groupMember.findMany.mockResolvedValue([
    { accountId: 'acct-a' },
    { accountId: 'acct-b' },
  ] as never)
  prismaMock.groupMember.findUnique.mockResolvedValue({
    role: 'ADMIN',
    status: 'ACTIVE',
  } as never)
  prismaMock.sharedExpense.findFirst.mockResolvedValue(
    hasSharedHistory ? ({ id: 'shared-1' } as never) : null,
  )
  prismaMock.sharedExpense.findMany.mockResolvedValue(
    (hasSharedHistory ? [sharedExpenseRow] : []) as never,
  )
  prismaMock.expense.findMany.mockResolvedValue(
    (settled ? [nativeSettlementRow] : []) as never,
  )
  prismaMock.group.update.mockResolvedValue({
    id: GROUP_ID,
    archived: true,
  } as never)
}

beforeEach(() => {
  planGroupDeletionNotificationsMock.mockClear()
})

describe('group deletion — shared-history friend ledgers', () => {
  it('schedules deletion when shared-history balances are net settled', async () => {
    mockFriendLedger({ hasSharedHistory: true, settled: true })

    const result = await scheduleGroupDeletion({
      groupId: GROUP_ID,
      actorAccountId: 'acct-a',
      now: NOW,
    })

    expect(result.scheduledDeletionAt.getTime()).toBeGreaterThan(NOW.getTime())
    expect(prismaMock.group.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: GROUP_ID },
        data: expect.objectContaining({
          archived: true,
          scheduledDeletionAt: result.scheduledDeletionAt,
        }),
      }),
    )
    expect(planGroupDeletionNotificationsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        groupId: GROUP_ID,
        event: 'scheduled',
        archive: true,
        scheduledDeletionAt: result.scheduledDeletionAt,
      }),
    )
  })

  it('keeps archive intent through mid-grace shared-history loss and archives at finalize', async () => {
    mockFriendLedger({ hasSharedHistory: true, settled: true })
    await scheduleGroupDeletion({
      groupId: GROUP_ID,
      actorAccountId: 'acct-a',
      now: NOW,
    })

    // The last shared expense disappears during the grace period, so the
    // recomputed lifecycle no longer detects shared history. The persisted
    // archive intent must still prevent hard deletion.
    mockFriendLedger({
      hasSharedHistory: false,
      settled: true,
      archived: true,
      scheduledDeletionAt: new Date(NOW.getTime() - 1000),
    })
    prismaMock.recurringExpenseSeries.updateMany.mockResolvedValue({
      count: 0,
    } as never)

    await expect(
      finalizeDueGroupDeletion(GROUP_ID, { now: NOW, boss: null }),
    ).resolves.toEqual({ finalized: true })

    expect(prismaMock.group.delete).not.toHaveBeenCalled()
    expect(prismaMock.ledger.delete).not.toHaveBeenCalled()
    expect(prismaMock.expense.deleteMany).not.toHaveBeenCalled()
    expect(planGroupDeletionNotificationsMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        groupId: GROUP_ID,
        event: 'archived',
        archive: true,
      }),
      expect.objectContaining({ boss: null }),
    )
  })

  it('cancels scheduled archival by clearing archive intent and sending an archive-aware notice', async () => {
    const deadline = new Date(NOW.getTime() + 60_000)
    mockFriendLedger({
      hasSharedHistory: true,
      settled: true,
      archived: true,
      scheduledDeletionAt: deadline,
    })

    await expect(
      cancelGroupDeletion({
        groupId: GROUP_ID,
        actorAccountId: 'acct-a',
        now: NOW,
      }),
    ).resolves.toEqual({ cancelled: true })

    expect(prismaMock.group.update).toHaveBeenCalledWith({
      where: { id: GROUP_ID },
      data: {
        archived: false,
        deletionRequestedAt: null,
        deletionRequestedById: null,
        scheduledDeletionAt: null,
      },
    })
    expect(planGroupDeletionNotificationsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        groupId: GROUP_ID,
        event: 'cancelled',
        archive: true,
        scheduledDeletionAt: deadline,
      }),
    )
  })

  it('blocks scheduling while shared-history balances are unsettled', async () => {
    mockFriendLedger({ hasSharedHistory: true, settled: false })

    await expect(
      scheduleGroupDeletion({
        groupId: GROUP_ID,
        actorAccountId: 'acct-a',
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    expect(prismaMock.group.update).not.toHaveBeenCalled()
  })

  it('archives a due settled shared-history ledger instead of deleting its settlement history', async () => {
    mockFriendLedger({
      hasSharedHistory: true,
      settled: true,
      scheduledDeletionAt: new Date(NOW.getTime() - 1000),
    })
    prismaMock.recurringExpenseSeries.updateMany.mockResolvedValue({
      count: 0,
    } as never)

    await expect(
      finalizeDueGroupDeletion(GROUP_ID, { now: NOW, boss: null }),
    ).resolves.toEqual({ finalized: true })

    expect(prismaMock.group.update).toHaveBeenCalledWith({
      where: { id: GROUP_ID },
      data: {
        archived: true,
        deletionRequestedAt: null,
        deletionRequestedById: null,
        scheduledDeletionAt: null,
      },
    })
    expect(prismaMock.expense.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.expense.create).not.toHaveBeenCalled()
    expect(prismaMock.group.delete).not.toHaveBeenCalled()
    expect(prismaMock.ledger.delete).not.toHaveBeenCalled()
    expect(prismaMock.expenseDocument.deleteMany).not.toHaveBeenCalled()
    // Clear the pending-deletion marker before touching recurring rows.
    expect(prismaMock.group.update.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.recurringExpenseSeries.updateMany.mock.invocationCallOrder[0]!,
    )
  })

  it('refuses to finalize when balances became unsettled after scheduling', async () => {
    mockFriendLedger({
      hasSharedHistory: true,
      settled: false,
      scheduledDeletionAt: new Date(NOW.getTime() - 1000),
    })

    await expect(
      finalizeDueGroupDeletion(GROUP_ID, { now: NOW, boss: null }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    expect(prismaMock.group.update).not.toHaveBeenCalled()
    expect(prismaMock.group.delete).not.toHaveBeenCalled()
    expect(prismaMock.ledger.delete).not.toHaveBeenCalled()
  })
})

describe('restoreArchivedFriendLedgerOnReuse', () => {
  function archivedGroup(overrides: Record<string, unknown> = {}) {
    return {
      id: GROUP_ID,
      groupType: 'FRIEND',
      archived: true,
      scheduledDeletionAt: null,
      friendPairKey: PAIR_KEY,
      members: [{ accountId: 'acct-a' }, { accountId: 'acct-b' }],
      ...overrides,
    }
  }

  it('unarchives an archived friend ledger for an active caller so reuse keeps its settlements', async () => {
    prismaMock.group.findUnique.mockResolvedValue(archivedGroup() as never)
    prismaMock.group.updateMany.mockResolvedValue({ count: 1 } as never)

    await expect(
      restoreArchivedFriendLedgerOnReuse({
        client: prismaMock,
        groupId: GROUP_ID,
        callerAccountId: 'acct-a',
      }),
    ).resolves.toEqual({ groupId: GROUP_ID, restored: true })
    expect(prismaMock.group.updateMany).toHaveBeenCalledWith({
      where: {
        id: GROUP_ID,
        groupType: 'FRIEND',
        archived: true,
        scheduledDeletionAt: null,
        AND: [
          {
            members: {
              some: { accountId: 'acct-a', status: 'ACTIVE' },
            },
          },
          {
            members: {
              some: { accountId: 'acct-b', status: 'ACTIVE' },
            },
          },
        ],
      },
      data: { archived: false },
    })
  })

  it('rejects malformed, duplicate, or non-pair friend keys before restoring', async () => {
    for (const friendPairKey of [
      'acct-a',
      'acct-a:acct-a',
      'acct-a:acct-b:acct-c',
    ]) {
      prismaMock.group.findUnique.mockResolvedValueOnce(
        archivedGroup({ friendPairKey }) as never,
      )
      await expect(
        restoreArchivedFriendLedgerOnReuse({
          client: prismaMock,
          groupId: GROUP_ID,
          callerAccountId: 'acct-a',
        }),
      ).resolves.toEqual({ groupId: GROUP_ID, restored: false })
    }
    expect(prismaMock.group.updateMany).not.toHaveBeenCalled()
  })

  it('does not revive an archived group with a scheduled deletion or inactive caller', async () => {
    prismaMock.group.findUnique.mockResolvedValueOnce(
      archivedGroup({
        scheduledDeletionAt: new Date('2027-01-01T00:00:00.000Z'),
      }) as never,
    )
    await expect(
      restoreArchivedFriendLedgerOnReuse({
        client: prismaMock,
        groupId: GROUP_ID,
        callerAccountId: 'acct-a',
      }),
    ).resolves.toEqual({ groupId: GROUP_ID, restored: false })

    prismaMock.group.findUnique.mockResolvedValueOnce(
      archivedGroup({ members: [{ accountId: 'acct-b' }] }) as never,
    )
    await expect(
      restoreArchivedFriendLedgerOnReuse({
        client: prismaMock,
        groupId: GROUP_ID,
        callerAccountId: 'acct-a',
      }),
    ).resolves.toEqual({ groupId: GROUP_ID, restored: false })
    expect(prismaMock.group.updateMany).not.toHaveBeenCalled()
  })

  it('does not restore an orphaned group left with zero active members or a deleted peer', async () => {
    prismaMock.group.findUnique.mockResolvedValueOnce(
      archivedGroup({ members: [] }) as never,
    )
    await expect(
      restoreArchivedFriendLedgerOnReuse({
        client: prismaMock,
        groupId: GROUP_ID,
        callerAccountId: 'acct-a',
      }),
    ).resolves.toEqual({ groupId: GROUP_ID, restored: false })

    prismaMock.group.findUnique.mockResolvedValueOnce(
      archivedGroup({ members: [{ accountId: 'acct-a' }] }) as never,
    )
    await expect(
      restoreArchivedFriendLedgerOnReuse({
        client: prismaMock,
        groupId: GROUP_ID,
        callerAccountId: 'acct-a',
      }),
    ).resolves.toEqual({ groupId: GROUP_ID, restored: false })
    expect(prismaMock.group.updateMany).not.toHaveBeenCalled()
  })

  it('leaves active friend ledgers and non-friend groups untouched', async () => {
    prismaMock.group.findUnique.mockResolvedValueOnce({
      id: GROUP_ID,
      groupType: 'FRIEND',
      archived: false,
    } as never)
    await expect(
      restoreArchivedFriendLedgerOnReuse({
        client: prismaMock,
        groupId: GROUP_ID,
        callerAccountId: 'acct-a',
      }),
    ).resolves.toEqual({ groupId: GROUP_ID, restored: false })

    prismaMock.group.findUnique.mockResolvedValueOnce({
      id: GROUP_ID,
      groupType: 'GROUP',
      archived: true,
    } as never)
    await expect(
      restoreArchivedFriendLedgerOnReuse({
        client: prismaMock,
        groupId: GROUP_ID,
        callerAccountId: 'acct-a',
      }),
    ).resolves.toEqual({ groupId: GROUP_ID, restored: false })
    expect(prismaMock.group.updateMany).not.toHaveBeenCalled()
  })
})
