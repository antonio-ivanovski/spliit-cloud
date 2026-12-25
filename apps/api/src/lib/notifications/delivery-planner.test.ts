// organize-imports-ignore: test/mocks must register the Prisma mock first.
import '../../test/mocks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  NotificationDeliveryStatus,
  emailTargetKey,
  pushTargetKey,
} from '@spliit/domain/notification-delivery'
import {
  NotificationCategory,
  NotificationChannel,
} from '@spliit/domain/notifications'

import { prismaMock } from '../../test/state'

const jobMocks = vi.hoisted(() => ({
  sendJob: vi.fn(),
  insertJobs: vi.fn(),
}))

vi.mock(import('@spliit/jobs'), async (importOriginal) => {
  const jobs = await importOriginal()
  return {
    ...jobs,
    sendJob: jobMocks.sendJob,
    insertJobs: jobMocks.insertJobs,
  }
})

vi.mock('./push', () => ({ isPushConfigured: true }))

const envMocks = vi.hoisted(() => ({ emailDeliveryEnabled: true }))

vi.mock('../env', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    isEmailDeliveryEnabled: () => envMocks.emailDeliveryEnabled,
  }
})

import type { SpliitBoss } from '@spliit/jobs'

import { planActivityNotificationDeliveries } from './delivery-planner'
import type { ActivityNotificationEvent } from './types'

function event(
  overrides: Partial<ActivityNotificationEvent> = {},
): ActivityNotificationEvent {
  return {
    activityId: 'activity-1',
    type: 'EXPENSE_CREATED',
    groupId: 'group-1',
    actor: { type: 'ACCOUNT', id: 'account-alice' },
    subject: { type: 'EXPENSE', id: 'expense-1' },
    data: { kind: 'expense', summary: 'Dinner' },
    occurredAt: new Date('2026-07-22T00:00:00Z'),
    ...overrides,
  }
}

const tx = prismaMock as unknown as Parameters<
  typeof planActivityNotificationDeliveries
>[0]['tx']

let lastCreatedIds: string[] = []

function mockExpenseParticipantAccount(accountId: string) {
  prismaMock.expense.findUnique.mockImplementation(((args: {
    select?: Record<string, unknown>
  }) => {
    if (args?.select?.ledger) {
      return Promise.resolve({
        id: 'expense-1',
        title: 'Dinner',
        amount: 4500,
        ledger: { currencyCode: null },
      })
    }
    return Promise.resolve({
      paidByList: [{ ledgerParticipantId: 'lp-bob', shares: 100 }],
      paidFor: [{ ledgerParticipantId: 'lp-bob', shares: 100 }],
      items: [],
      itemizedRemainder: null,
    })
  }) as never)
  prismaMock.ledgerParticipant.findMany.mockResolvedValue([
    { groupMember: { accountId, status: 'ACTIVE' } },
  ] as never)
  prismaMock.groupMember.findFirst.mockResolvedValue(null)
}

function mockGroup(
  overrides: Partial<{ id: string; name: string; groupType: string }> = {},
) {
  prismaMock.group.findUnique.mockResolvedValue({
    id: 'group-1',
    name: 'Trip',
    groupType: 'GROUP',
    ...overrides,
  } as never)
}

function mockAccount(
  id: string,
  name = `User ${id}`,
): { id: string; name: string } {
  return { id, name }
}

beforeEach(() => {
  jobMocks.sendJob.mockReset()
  envMocks.emailDeliveryEnabled = true
  lastCreatedIds = []
  prismaMock.accountNotificationPreference.findMany.mockResolvedValue(
    [] as never,
  )
  prismaMock.pushSubscription.findMany.mockResolvedValue([] as never)
  prismaMock.groupMember.findMany.mockResolvedValue([] as never)
  prismaMock.notificationDelivery.createMany.mockImplementation((async (args: {
    data: Array<{ id: string }>
  }) => {
    const rows = Array.isArray(args.data) ? args.data : [args.data]
    lastCreatedIds = rows.map((row) => row.id)
    return { count: rows.length }
  }) as never)
  prismaMock.notificationDelivery.findMany.mockImplementation((async () =>
    lastCreatedIds.map((id) => ({ id }))) as never)
  mockExpenseParticipantAccount('account-bob')
  mockGroup()
  prismaMock.user.findUnique.mockImplementation((async (args: {
    where: { id: string }
  }) => mockAccount(args.where.id)) as never)
  prismaMock.user.findMany.mockImplementation((async (args: {
    where?: { id?: { in?: string[] } | string }
  }) => {
    const ids = (() => {
      if (!args?.where?.id) return [] as string[]
      if (typeof args.where.id === 'string') return [args.where.id]
      return args.where.id.in ?? []
    })()
    return ids.map((id) => mockAccount(id))
  }) as never)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('planActivityNotificationDeliveries', () => {
  it('attaches the recipient share to expense_created snapshots', async () => {
    prismaMock.expense.findUnique.mockImplementation((() =>
      Promise.resolve({
        id: 'expense-1',
        title: 'Dinner',
        amount: 4500,
        categoryId: 'general',
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'BY_AMOUNT',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        ledger: { currencyCode: 'EUR' },
        paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 4500 }],
        paidFor: [
          { ledgerParticipantId: 'lp-alice', shares: 3000 },
          { ledgerParticipantId: 'lp-bob', shares: 1500 },
        ],
        items: [],
        itemizedRemainder: null,
      })) as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-alice',
        groupMember: { accountId: 'account-alice', status: 'ACTIVE' },
      },
      {
        id: 'lp-bob',
        groupMember: { accountId: 'account-bob', status: 'ACTIVE' },
      },
    ] as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    await planActivityNotificationDeliveries({ event: event(), tx, boss: null })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { personal?: unknown } }>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.snapshot.personal).toEqual({
      paid: 0,
      owed: 1500,
      currencyCode: 'EUR',
      isSettlement: false,
    })
  })

  it('appends the recipient share to the push body', async () => {
    prismaMock.expense.findUnique.mockImplementation((() =>
      Promise.resolve({
        id: 'expense-1',
        title: 'Dinner',
        amount: 4500,
        categoryId: 'general',
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'BY_AMOUNT',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        ledger: { currencyCode: 'EUR' },
        paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 4500 }],
        paidFor: [
          { ledgerParticipantId: 'lp-alice', shares: 3000 },
          { ledgerParticipantId: 'lp-bob', shares: 1500 },
        ],
        items: [],
        itemizedRemainder: null,
      })) as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-alice',
        groupMember: { accountId: 'account-alice', status: 'ACTIVE' },
      },
      {
        id: 'lp-bob',
        groupMember: { accountId: 'account-bob', status: 'ACTIVE' },
      },
    ] as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.PUSH],
      },
    ] as never)
    prismaMock.pushSubscription.findMany.mockResolvedValue([
      { id: 'push-1', accountId: 'account-bob' },
    ] as never)

    await planActivityNotificationDeliveries({ event: event(), tx, boss: null })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { push?: { body: string } } }>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.snapshot.push?.body).toContain('You owe')
  })

  it('attaches the recipient share to expense_updated snapshots', async () => {
    prismaMock.expense.findUnique.mockImplementation((() =>
      Promise.resolve({
        id: 'expense-1',
        title: 'Dinner',
        amount: 5000,
        categoryId: 'general',
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'BY_AMOUNT',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        ledger: { currencyCode: 'EUR' },
        paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 5000 }],
        paidFor: [
          { ledgerParticipantId: 'lp-alice', shares: 3000 },
          { ledgerParticipantId: 'lp-bob', shares: 2000 },
        ],
        items: [],
        itemizedRemainder: null,
      })) as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-alice',
        groupMember: { accountId: 'account-alice', status: 'ACTIVE' },
      },
      {
        id: 'lp-bob',
        groupMember: { accountId: 'account-bob', status: 'ACTIVE' },
      },
    ] as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CHANGED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    await planActivityNotificationDeliveries({
      event: event({
        type: 'EXPENSE_UPDATED',
        data: {
          kind: 'expense',
          affectedParticipants: ['lp-alice', 'lp-bob'],
        },
      }),
      tx,
      boss: null,
    })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { personal?: unknown } }>
    expect(rows).toHaveLength(1)
    // The updated share is the new share, not a delta.
    expect(rows[0]?.snapshot.personal).toEqual({
      paid: 0,
      owed: 2000,
      currencyCode: 'EUR',
      isSettlement: false,
    })
  })

  it('marks settlement shares so the line reads lent or borrowed', async () => {
    prismaMock.expense.findUnique.mockImplementation((() =>
      Promise.resolve({
        id: 'expense-1',
        title: 'Settlement',
        amount: 2000,
        categoryId: 'settlement',
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'BY_AMOUNT',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        ledger: { currencyCode: 'EUR' },
        paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 2000 }],
        paidFor: [{ ledgerParticipantId: 'lp-bob', shares: 2000 }],
        items: [],
        itemizedRemainder: null,
      })) as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-alice',
        groupMember: { accountId: 'account-alice', status: 'ACTIVE' },
      },
      {
        id: 'lp-bob',
        groupMember: { accountId: 'account-bob', status: 'ACTIVE' },
      },
    ] as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
      },
    ] as never)
    prismaMock.pushSubscription.findMany.mockResolvedValue([
      { id: 'push-1', accountId: 'account-bob' },
    ] as never)

    await planActivityNotificationDeliveries({ event: event(), tx, boss: null })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{
      snapshot: { personal?: unknown; push?: { body: string } }
    }>
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.snapshot.personal).toEqual({
        paid: 0,
        owed: 2000,
        currencyCode: 'EUR',
        isSettlement: true,
      })
    }
    const pushRow = rows.find((row) => row.snapshot.push)
    expect(pushRow?.snapshot.push?.body).toMatch(/You borrowed/)
  })

  it('plans generic delivery for negative-amount expenses', async () => {
    // Income and refund expenses carry negative shares with no sensible
    // personal rendering. Delivery must still happen, without the line.
    prismaMock.expense.findUnique.mockImplementation((() =>
      Promise.resolve({
        id: 'expense-1',
        title: 'Refund',
        amount: -4500,
        categoryId: 'general',
        splitMode: 'EVENLY',
        paidBySplitMode: 'BY_AMOUNT',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        ledger: { currencyCode: 'EUR' },
        paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 100 }],
        paidFor: [
          { ledgerParticipantId: 'lp-alice', shares: 100 },
          { ledgerParticipantId: 'lp-bob', shares: 100 },
        ],
        items: [],
        itemizedRemainder: null,
      })) as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-alice',
        groupMember: { accountId: 'account-alice', status: 'ACTIVE' },
      },
      {
        id: 'lp-bob',
        groupMember: { accountId: 'account-bob', status: 'ACTIVE' },
      },
    ] as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    expect(ids).toHaveLength(1)
    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { personal?: unknown } }>
    expect(rows[0]?.snapshot.personal).toBeUndefined()
  })

  it('appends the recipient share to the push body', async () => {
    prismaMock.expense.findUnique.mockImplementation((() =>
      Promise.resolve({
        id: 'expense-1',
        title: 'Dinner',
        amount: 4500,
        categoryId: 'general',
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'BY_AMOUNT',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        ledger: { currencyCode: 'EUR' },
        paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 4500 }],
        paidFor: [
          { ledgerParticipantId: 'lp-alice', shares: 3000 },
          { ledgerParticipantId: 'lp-bob', shares: 1500 },
        ],
        items: [],
        itemizedRemainder: null,
      })) as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-alice',
        groupMember: { accountId: 'account-alice', status: 'ACTIVE' },
      },
      {
        id: 'lp-bob',
        groupMember: { accountId: 'account-bob', status: 'ACTIVE' },
      },
    ] as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.PUSH],
      },
    ] as never)
    prismaMock.pushSubscription.findMany.mockResolvedValue([
      { id: 'push-1', accountId: 'account-bob' },
    ] as never)

    await planActivityNotificationDeliveries({ event: event(), tx, boss: null })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { push?: { body: string } } }>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.snapshot.push?.body).toContain('You owe')
  })

  it('plans generic delivery when the row lacks split fields', async () => {
    // Legacy-shaped rows without split columns must degrade to no personal
    // line instead of failing the plan.
    prismaMock.expense.findUnique.mockImplementation(((args: {
      select?: Record<string, unknown>
    }) => {
      if (args?.select?.ledger) {
        return Promise.resolve({
          id: 'expense-1',
          title: 'Dinner',
          amount: 4500,
          ledger: { currencyCode: 'EUR' },
        })
      }
      return Promise.resolve({
        paidByList: [{ ledgerParticipantId: 'lp-bob', shares: 100 }],
        paidFor: [{ ledgerParticipantId: 'lp-bob', shares: 100 }],
        items: [],
        itemizedRemainder: null,
      })
    }) as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    expect(ids).toHaveLength(1)
    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { personal?: unknown } }>
    expect(rows[0]?.snapshot.personal).toBeUndefined()
  })

  it('persists the expense preview destination for both email and push', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
      },
    ] as never)
    prismaMock.pushSubscription.findMany.mockResolvedValue([
      { id: 'push-1', accountId: 'account-bob' },
    ] as never)

    await planActivityNotificationDeliveries({ event: event(), tx, boss: null })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{
      channel: NotificationChannel
      snapshot: { link: string; push?: { url: string } }
    }>
    expect(rows).toHaveLength(2)
    const destination =
      'http://localhost:3000/groups/group-1/expenses/expense-1'
    expect(
      rows.find((row) => row.channel === NotificationChannel.EMAIL)?.snapshot
        .link,
    ).toBe(destination)
    expect(
      rows.find((row) => row.channel === NotificationChannel.PUSH)?.snapshot,
    ).toMatchObject({
      link: destination,
      push: { url: destination },
    })
  })

  it.each([
    {
      type: 'EXPENSE_UPDATED' as const,
      category: NotificationCategory.EXPENSE_CHANGED,
      data: { kind: 'expense' as const, affectedParticipants: ['lp-bob'] },
    },
    {
      type: 'EXPENSE_COMMENTED' as const,
      category: NotificationCategory.EXPENSE_COMMENT,
      data: {
        kind: 'expense_comment' as const,
        commentId: 'comment-1',
        expenseTitle: 'Dinner',
        authorName: 'Alice',
        excerpt: 'Looks good',
      },
    },
    {
      type: 'RECURRING_EXPENSE_CREATED' as const,
      category: NotificationCategory.RECURRING_EXPENSE_CREATED,
      data: { kind: 'expense' as const, summary: 'Recurring dinner' },
    },
  ])(
    'links $type to its viewable expense',
    async ({ type, category, data }) => {
      if (type === 'EXPENSE_COMMENTED') {
        prismaMock.expenseComment.findMany.mockResolvedValue([] as never)
      }
      prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
        {
          accountId: 'account-bob',
          category,
          channels: [NotificationChannel.EMAIL],
        },
      ] as never)

      await planActivityNotificationDeliveries({
        event: event({ type, data }),
        tx,
        boss: null,
      })

      const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
        ?.data as Array<{ snapshot: { link: string } }>
      expect(rows[0]?.snapshot.link).toBe(
        'http://localhost:3000/groups/group-1/expenses/expense-1',
      )
    },
  )

  it('keeps the group destination when the referenced expense is unavailable', async () => {
    prismaMock.expense.findUnique.mockImplementation(
      (args: { select?: Record<string, unknown> }) =>
        args?.select?.ledger
          ? Promise.resolve(null)
          : Promise.resolve({
              paidByList: [{ ledgerParticipantId: 'lp-bob', shares: 100 }],
              paidFor: [{ ledgerParticipantId: 'lp-bob', shares: 100 }],
              items: [],
              itemizedRemainder: null,
            }),
    )
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CHANGED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    await planActivityNotificationDeliveries({
      event: event({
        type: 'EXPENSE_UPDATED',
        data: { kind: 'expense', affectedParticipants: ['lp-bob'] },
      }),
      tx,
      boss: null,
    })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { link: string } }>
    expect(rows[0]?.snapshot.link).toBe('http://localhost:3000/groups/group-1')
  })

  it('plans nothing when only EMAIL applies and delivery is disabled (no SMTP)', async () => {
    envMocks.emailDeliveryEnabled = false
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    expect(ids).toHaveLength(0)
    expect(prismaMock.notificationDelivery.createMany).not.toHaveBeenCalled()
  })

  it('excludes the actor from recipients when includeActorAsRecipient is not set', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    expect(ids).toHaveLength(1)
    const data = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as { recipientAccountId: string }[]
    expect(data.map((row) => row.recipientAccountId)).toEqual(['account-bob'])
  })

  it('honours an explicit account/category preference override', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.PUSH],
      },
    ] as never)
    prismaMock.pushSubscription.findMany.mockResolvedValue([
      { id: 'push-1', accountId: 'account-bob' },
      { id: 'push-2', accountId: 'account-bob' },
    ] as never)

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    expect(ids).toHaveLength(2)
    const data = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{
      recipientAccountId: string
      channel: NotificationChannel
      targetKey: string
      pushSubscriptionId: string | null
    }>
    expect(data.every((row) => row.channel === NotificationChannel.PUSH)).toBe(
      true,
    )
    expect(data.map((row) => row.targetKey).sort()).toEqual(
      [pushTargetKey('push-1'), pushTargetKey('push-2')].sort(),
    )
    expect(jobMocks.sendJob).not.toHaveBeenCalled()
  })

  it('uses system defaults when no preference row exists', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue(
      [] as never,
    )
    prismaMock.pushSubscription.findMany.mockResolvedValue([] as never)

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    expect(ids).toHaveLength(1)
    const data = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ channel: NotificationChannel; targetKey: string }>
    expect(data[0]?.channel).toBe(NotificationChannel.EMAIL)
    expect(data[0]?.targetKey).toBe(emailTargetKey('account-bob'))
  })

  it('emits zero rows when the stored preference is empty (reset)', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [],
      },
    ] as never)

    const accountCallsBefore = prismaMock.user.findMany.mock.calls.length

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    expect(ids).toEqual([])
    expect(prismaMock.notificationDelivery.createMany).not.toHaveBeenCalled()
    // The snapshot preload (account.findMany) must not run when no
    // delivery can be created.
    expect(prismaMock.user.findMany.mock.calls.length).toBe(accountCallsBefore)
  })

  it('creates one row per push subscription for the same recipient', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.PUSH],
      },
    ] as never)
    prismaMock.pushSubscription.findMany.mockResolvedValue([
      { id: 'push-1', accountId: 'account-bob' },
      { id: 'push-2', accountId: 'account-bob' },
      { id: 'push-3', accountId: 'account-bob' },
    ] as never)

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    expect(ids).toHaveLength(3)
    const data = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ pushSubscriptionId: string }>
    expect(data.map((row) => row.pushSubscriptionId).sort()).toEqual([
      'push-1',
      'push-2',
      'push-3',
    ])
  })

  it('does not create any row when push is selected but no subscription exists', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.PUSH],
      },
    ] as never)
    prismaMock.pushSubscription.findMany.mockResolvedValue([] as never)

    const accountCallsBefore = prismaMock.user.findMany.mock.calls.length

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    expect(ids).toEqual([])
    expect(prismaMock.notificationDelivery.createMany).not.toHaveBeenCalled()
    // The snapshot preload (account.findMany) must not run when no
    // delivery can be created.
    expect(prismaMock.user.findMany.mock.calls.length).toBe(accountCallsBefore)
  })

  it('relies on skipDuplicates so a replayed event yields no extra rows', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    const createCall =
      prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
    expect(createCall?.skipDuplicates).toBe(true)
    expect(
      (createCall?.data as Array<{ eventKey: string }> | undefined)?.[0]
        ?.eventKey,
    ).toBe('activity:activity-1')
  })

  it('deduplicates drafts that share eventKey/account/channel/target', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)
    prismaMock.notificationDelivery.findMany.mockResolvedValue([
      { id: 'delivery-already-exists' },
    ] as never)

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    expect(ids).toEqual([])
    expect(prismaMock.notificationDelivery.createMany).toHaveBeenCalledTimes(1)
  })

  it('enqueues notification.deliver jobs when a boss is provided', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)
    const boss = {} as SpliitBoss

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss,
    })

    expect(ids).toHaveLength(1)
    const deliveryId = ids[0]!
    expect(jobMocks.insertJobs).toHaveBeenCalledTimes(1)
    expect(jobMocks.insertJobs).toHaveBeenCalledWith(
      boss,
      'notification.deliver',
      [{ deliveryId }],
      expect.objectContaining({ db: expect.anything() }),
    )
    expect(prismaMock.notificationDelivery.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skipDuplicates: true,
        data: expect.arrayContaining([
          expect.objectContaining({
            status: NotificationDeliveryStatus.PENDING,
            eventKey: 'activity:activity-1',
            recipientAccountId: 'account-bob',
            channel: NotificationChannel.EMAIL,
            targetKey: emailTargetKey('account-bob'),
          }),
        ]),
      }),
    )
  })

  it('attaches payers, category, settlement flag, and date to expense_created snapshots', async () => {
    prismaMock.expense.findUnique.mockImplementation((() =>
      Promise.resolve({
        id: 'expense-1',
        title: 'Dinner',
        amount: 4500,
        categoryId: 'general',
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'BY_AMOUNT',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        ledger: { currencyCode: 'EUR' },
        paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 4500 }],
        paidFor: [
          { ledgerParticipantId: 'lp-alice', shares: 3000 },
          { ledgerParticipantId: 'lp-bob', shares: 1500 },
        ],
        items: [],
        itemizedRemainder: null,
      })) as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-alice',
        groupMember: { accountId: 'account-alice', status: 'ACTIVE' },
      },
      {
        id: 'lp-bob',
        groupMember: { accountId: 'account-bob', status: 'ACTIVE' },
      },
    ] as never)
    prismaMock.groupMember.count.mockResolvedValue(2 as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    await planActivityNotificationDeliveries({
      event: event({
        data: { kind: 'expense', summary: 'Dinner', date: '2026-07-22' },
      }),
      tx,
      boss: null,
    })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: Record<string, unknown> }>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.snapshot).toMatchObject({
      kind: 'expense_created',
      date: '2026-07-22',
      actor: { id: 'account-alice', type: 'ACCOUNT' },
      group: { id: 'group-1', name: 'Trip', displayName: 'Trip' },
      expense: {
        id: 'expense-1',
        description: 'Dinner',
        amount: 4500,
        currencyCode: 'EUR',
        categoryName: 'General',
        isSettlement: false,
        paidBy: [{ name: 'User account-alice', amount: 4500 }],
      },
    })
    const createdGroup = rows[0]?.snapshot.group as
      | { memberCount?: number }
      | undefined
    expect(createdGroup?.memberCount).toBe(2)
  })

  it('omits enrichment fields on expense_updated snapshots (names only)', async () => {
    prismaMock.expense.findUnique.mockImplementation((() =>
      Promise.resolve({
        id: 'expense-1',
        title: 'Dinner',
        amount: 5000,
        categoryId: 'general',
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'BY_AMOUNT',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        ledger: { currencyCode: 'EUR' },
        paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 5000 }],
        paidFor: [
          { ledgerParticipantId: 'lp-alice', shares: 3000 },
          { ledgerParticipantId: 'lp-bob', shares: 2000 },
        ],
        items: [],
        itemizedRemainder: null,
      })) as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-alice',
        groupMember: { accountId: 'account-alice', status: 'ACTIVE' },
      },
      {
        id: 'lp-bob',
        groupMember: { accountId: 'account-bob', status: 'ACTIVE' },
      },
    ] as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CHANGED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    await planActivityNotificationDeliveries({
      event: event({
        type: 'EXPENSE_UPDATED',
        data: {
          kind: 'expense',
          changedFields: ['amount'],
          affectedParticipants: ['lp-alice', 'lp-bob'],
        },
      }),
      tx,
      boss: null,
    })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: Record<string, unknown> }>
    expect(rows).toHaveLength(1)
    const expense = rows[0]?.snapshot.expense as Record<string, unknown>
    expect(expense).toEqual({
      id: 'expense-1',
      description: 'Dinner',
      amount: 5000,
      currencyCode: 'EUR',
    })
    // Group/actor enrichment still applies to edited notifications.
    expect(rows[0]?.snapshot.group).toMatchObject({
      id: 'group-1',
      displayName: 'Trip',
    })
    expect(rows[0]?.snapshot.actor).toMatchObject({
      id: 'account-alice',
      type: 'ACCOUNT',
    })
  })

  it('resolves the peer-aware display name for friend-ledger groups', async () => {
    mockGroup({
      groupType: 'FRIEND',
      name: 'abc123',
    })
    prismaMock.group.findUnique.mockResolvedValue({
      id: 'group-1',
      name: 'abc123',
      groupType: 'FRIEND',
      members: [
        { account: { id: 'account-alice', name: 'Alice' } },
        { account: { id: 'account-bob', name: 'Bob' } },
      ],
      invitations: [],
    } as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    await planActivityNotificationDeliveries({ event: event(), tx, boss: null })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { group: Record<string, unknown> } }>
    expect(rows[0]?.snapshot.group.displayName).toBe(
      'your friend ledger with Alice',
    )
  })

  it('builds an enriched push body with amount, group, and payer', async () => {
    prismaMock.expense.findUnique.mockImplementation((() =>
      Promise.resolve({
        id: 'expense-1',
        title: 'Dinner',
        amount: 4500,
        categoryId: 'general',
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'BY_AMOUNT',
        originalAmount: null,
        originalCurrency: null,
        conversionRate: null,
        ledger: { currencyCode: 'EUR' },
        paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 4500 }],
        paidFor: [
          { ledgerParticipantId: 'lp-alice', shares: 3000 },
          { ledgerParticipantId: 'lp-bob', shares: 1500 },
        ],
        items: [],
        itemizedRemainder: null,
      })) as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-alice',
        groupMember: { accountId: 'account-alice', status: 'ACTIVE' },
      },
      {
        id: 'lp-bob',
        groupMember: { accountId: 'account-bob', status: 'ACTIVE' },
      },
    ] as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.PUSH],
      },
    ] as never)
    prismaMock.pushSubscription.findMany.mockResolvedValue([
      { id: 'push-1', accountId: 'account-bob' },
    ] as never)

    await planActivityNotificationDeliveries({ event: event(), tx, boss: null })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { push?: { title: string; body: string } } }>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.snapshot.push?.title).toBe('Expense added')
    const body = rows[0]?.snapshot.push?.body ?? ''
    expect(body).toContain('"Dinner"')
    expect(body).toContain('Trip')
    expect(body).toContain('Paid by')
    expect(body).toContain('You owe')
  })

  it('keeps the snapshot preloads constant regardless of fan-out size', async () => {
    // 25 EMAIL recipients × 4 PUSH subscriptions each = 125 drafts.
    // The planner must still resolve accounts / group / expense in
    // O(1) round-trips so the transaction connection is not pinned
    // for the duration of N look-ups.
    const recipientIds = Array.from(
      { length: 25 },
      (_, i) => `account-recipient-${i}`,
    )
    const subscriptions = recipientIds.flatMap((accountId) =>
      [0, 1, 2, 3].map((j) => ({
        id: `${accountId}-sub-${j}`,
        accountId,
      })),
    )
    prismaMock.ledgerParticipant.findMany.mockResolvedValue(
      recipientIds.map((accountId) => ({
        groupMember: { accountId, status: 'ACTIVE' },
      })) as never,
    )
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue(
      recipientIds.map((accountId) => ({
        accountId,
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL, NotificationChannel.PUSH],
      })) as never,
    )
    prismaMock.pushSubscription.findMany.mockResolvedValue(
      subscriptions as never,
    )
    const accountFindManyCalls: unknown[] = []
    prismaMock.user.findMany.mockImplementation((async (args: unknown) => {
      accountFindManyCalls.push(args)
      const ids =
        (args as { where?: { id?: { in?: string[] } } })?.where?.id?.in ?? []
      return ids.map((id) => ({ id: String(id), name: `User ${id}` }))
    }) as never)
    const groupCallsBefore = prismaMock.group.findUnique.mock.calls.length
    const expenseCallsBefore = prismaMock.expense.findUnique.mock.calls.length
    const pushCallsBefore =
      prismaMock.pushSubscription.findMany.mock.calls.length

    const ids = await planActivityNotificationDeliveries({
      event: event(),
      tx,
      boss: null,
    })

    expect(ids).toHaveLength(25 + 25 * 4)
    // Snapshot preloads must stay O(1) regardless of recipient count.
    // The handler also reads expense/group once to resolve participants, so
    // the relevant assertion is that fan-out does not multiply these calls.
    expect(accountFindManyCalls).toHaveLength(1)
    expect(
      prismaMock.group.findUnique.mock.calls.length - groupCallsBefore,
    ).toBe(1)
    // The handler reads expense once for participant resolution; the
    // preloader reads it once for the snapshot summary. Both are
    // independent of fan-out, so the total should be small and constant.
    expect(
      prismaMock.expense.findUnique.mock.calls.length - expenseCallsBefore,
    ).toBeLessThanOrEqual(2)
    expect(
      prismaMock.pushSubscription.findMany.mock.calls.length - pushCallsBefore,
    ).toBe(1)
  })
  it('delivers shared-expense activity only to active participants with a shared link', async () => {
    prismaMock.sharedExpenseParticipant.findMany.mockImplementation(((args?: {
      select?: Record<string, unknown>
    }) => {
      if (args?.select && 'removedAt' in args.select) {
        return Promise.resolve([
          { accountId: 'account-alice', removedAt: null },
          { accountId: 'account-bob', removedAt: null },
          { accountId: 'account-bob', removedAt: null },
          { accountId: 'account-removed', removedAt: new Date() },
          { accountId: null, removedAt: null },
        ])
      }
      return Promise.resolve([
        { ledgerParticipantId: 'lp-alice', accountId: 'account-alice' },
        { ledgerParticipantId: 'lp-bob', accountId: 'account-bob' },
      ])
    }) as never)
    prismaMock.sharedExpense.findUnique.mockResolvedValue({
      id: 'shared-1',
      participants: [
        {
          accountId: 'account-bob',
          removedAt: null,
          account: { id: 'account-bob', name: 'Bob', email: 'bob@test' },
        },
        {
          accountId: 'account-alice',
          removedAt: null,
          account: { id: 'account-alice', name: 'Alice', email: 'alice@test' },
        },
        {
          accountId: 'account-removed',
          removedAt: new Date(),
          account: { id: 'account-removed', name: 'Removed', email: null },
        },
        { accountId: null, removedAt: null, account: null },
      ],
    } as never)
    prismaMock.expense.findUnique.mockResolvedValue({
      id: 'expense-1',
      title: 'Dinner',
      amount: 4500,
      categoryId: 'general',
      splitMode: 'BY_AMOUNT',
      paidBySplitMode: 'BY_AMOUNT',
      originalAmount: null,
      originalCurrency: null,
      conversionRate: null,
      ledger: { currencyCode: 'EUR' },
      paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 4500 }],
      paidFor: [
        { ledgerParticipantId: 'lp-alice', shares: 3000 },
        { ledgerParticipantId: 'lp-bob', shares: 1500 },
      ],
      items: [],
      itemizedRemainder: null,
    } as never)
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    await planActivityNotificationDeliveries({
      event: event({
        groupId: '',
        sharedExpenseId: 'shared-1',
        actor: { type: 'ACCOUNT', id: 'account-alice' },
        subject: { type: 'EXPENSE', id: 'expense-1' },
        data: {
          kind: 'expense',
          title: 'Dinner',
          amount: 4500,
          currencyCode: null,
        },
      }),
      tx,
      boss: null,
    })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{
      recipientAccountId: string
      snapshot: {
        link: string
        group: { type: string; displayName?: string }
        personal?: unknown
      }
    }>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.recipientAccountId).toBe('account-bob')
    expect(rows[0]?.snapshot).toMatchObject({
      link: 'http://localhost:3000/shared-expenses/shared-1',
      group: {
        type: 'SHARED_EXPENSE',
        displayName: 'shared expense with Alice',
      },
      personal: {
        paid: 0,
        owed: 1500,
        currencyCode: 'EUR',
        isSettlement: false,
      },
    })
  })

  it('suppresses shared-expense delivery when the account disables notifications', async () => {
    prismaMock.sharedExpenseParticipant.findMany.mockResolvedValue([
      { accountId: 'account-bob', removedAt: null },
    ] as never)
    prismaMock.accountPreference.findMany.mockResolvedValue([
      { accountId: 'account-bob', notificationsEnabled: false },
    ] as never)

    const ids = await planActivityNotificationDeliveries({
      event: event({
        groupId: '',
        sharedExpenseId: 'shared-1',
        actor: { type: 'ACCOUNT', id: 'account-alice' },
        subject: { type: 'EXPENSE', id: 'expense-1' },
        data: { kind: 'expense', title: 'Dinner' },
      }),
      tx,
      boss: null,
    })

    expect(ids).toEqual([])
    expect(prismaMock.notificationDelivery.createMany).not.toHaveBeenCalled()
  })
})

describe('planActivityNotificationDeliveries transaction rollback', () => {
  it('propagates errors from notificationDelivery.createMany', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)
    prismaMock.notificationDelivery.createMany.mockRejectedValue(
      new Error('db boom'),
    )

    await expect(
      planActivityNotificationDeliveries({
        event: event(),
        tx,
        boss: null,
      }),
    ).rejects.toThrow('db boom')
    expect(jobMocks.sendJob).not.toHaveBeenCalled()
  })

  it('propagates errors from insertJobs', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)
    jobMocks.insertJobs.mockRejectedValue(new Error('enqueue boom'))

    await expect(
      planActivityNotificationDeliveries({
        event: event(),
        tx,
        boss: {} as SpliitBoss,
      }),
    ).rejects.toThrow('enqueue boom')
  })
})

describe('planActivityNotificationDeliveries — event data handling', () => {
  it('keeps a deleted-expense notification at the group even before the row disappears', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.EXPENSE_CHANGED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    await planActivityNotificationDeliveries({
      event: event({
        type: 'EXPENSE_DELETED',
        data: { kind: 'expense', affectedParticipants: ['lp-bob'] },
      }),
      tx,
      boss: null,
    })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { link: string } }>
    expect(rows[0]?.snapshot.link).toBe('http://localhost:3000/groups/group-1')
  })

  it('reconstructs a deleted expense snapshot from parsed activity data', async () => {
    // The expense row is gone (delete-and-notify), so loadExpenseSummary
    // (which selects the ledger) returns null. Participant resolution
    // uses a different select and must still succeed.
    prismaMock.expense.findUnique.mockImplementation(
      (args: { select?: Record<string, unknown> }) => {
        if (args?.select?.ledger) return Promise.resolve(null)
        return Promise.resolve({
          paidByList: [{ ledgerParticipantId: 'lp-bob', shares: 100 }],
          paidFor: [{ ledgerParticipantId: 'lp-bob', shares: 100 }],
          items: [],
          itemizedRemainder: null,
        }) as never
      },
    )
    const ev = event({
      type: 'EXPENSE_DELETED',
      subject: { type: 'EXPENSE', id: 'expense-1' },
      data: {
        kind: 'expense',
        title: 'Hotel',
        amount: 12000,
        currencyCode: 'EUR',
        affectedParticipants: ['lp-bob'],
      },
    })
    const ids = await planActivityNotificationDeliveries({
      event: ev,
      tx,
      boss: null,
    })
    expect(ids).toHaveLength(1)
    const data = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { expense: unknown; link: string } }>
    expect(data[0]?.snapshot).toMatchObject({
      kind: 'expense_deleted',
      link: 'http://localhost:3000/groups/group-1',
      expense: {
        id: 'expense-1',
        description: 'Hotel',
        amount: 12000,
        currencyCode: 'EUR',
      },
    })
  })

  it('keeps recurring summaries at the group even if an expense subject is present', async () => {
    prismaMock.accountNotificationPreference.findMany.mockResolvedValue([
      {
        accountId: 'account-bob',
        category: NotificationCategory.RECURRING_EXPENSE_CREATED,
        channels: [NotificationChannel.EMAIL],
      },
    ] as never)

    await planActivityNotificationDeliveries({
      event: event({
        type: 'RECURRING_EXPENSE_CREATED',
        data: {
          kind: 'recurring_expense_summary',
          count: 2,
          startDate: '2026-07-20',
          endDate: '2026-07-21',
          operation: 'create',
          affectedParticipants: ['lp-bob'],
        },
      }),
      tx,
      boss: null,
    })

    const rows = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{ snapshot: { link: string } }>
    expect(rows[0]?.snapshot.link).toBe('http://localhost:3000/groups/group-1')
  })

  it('renders a friend-ledger event through the friend_added branch', async () => {
    const ev = event({
      activityId: null,
      type: 'INVITATION_CREATED',
      notificationCategory: NotificationCategory.FRIEND_ADDED,
      recipientAccountId: 'account-bob',
      customEventKey: 'friend:group-1:account-bob',
      data: { kind: 'invitation', summary: 'Bob added you' },
    })
    const ids = await planActivityNotificationDeliveries({
      event: ev,
      tx,
      boss: null,
    })
    expect(ids).toHaveLength(1)
    const data = prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]
      ?.data as Array<{
      activityId: string | null
      eventKey: string
      snapshot: { kind: string }
    }>
    // The synthetic event has no Activity row, so the FK must be null and
    // the event identity carried by customEventKey.
    expect(data[0]?.activityId).toBeNull()
    expect(data[0]?.eventKey).toBe('friend:group-1:account-bob')
    // The effective category (FRIEND_ADDED) wins over the INVITATION_CREATED
    // activity type, so the friend_added snapshot/email branch is used.
    expect(data[0]?.snapshot.kind).toBe('friend_added')
  })
})
