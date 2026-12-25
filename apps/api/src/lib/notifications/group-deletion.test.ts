// organize-imports-ignore: test/mocks must register the Prisma mock first.
import '../../test/mocks'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { NotificationChannel } from '@spliit/domain/notifications'

import { prismaMock, sendEmailMock } from '../../test/state'

const jobMocks = vi.hoisted(() => ({
  insertJobs: vi.fn(async () => [] as string[] | null),
}))
const bossMock = vi.hoisted(() => ({
  getApiBoss: vi.fn(async () => null as unknown),
}))

vi.mock(import('@spliit/jobs'), async (importOriginal) => {
  const jobs = await importOriginal()
  return { ...jobs, insertJobs: jobMocks.insertJobs }
})
vi.mock('../api/boss', () => ({ getApiBoss: bossMock.getApiBoss }))

import type { Prisma } from '@spliit/db'
import type { SpliitBoss } from '@spliit/jobs'

import {
  GROUP_DELETION_CATEGORY,
  deliverySnapshotV1Schema,
} from './delivery-snapshot'
import { emailDeliverySender } from './email-delivery-sender'
import { planGroupDeletionNotifications } from './group-deletion'

const tx = prismaMock as unknown as Prisma.TransactionClient

type CreatedRow = {
  id: string
  eventKey: string
  recipientAccountId: string
  channel: string
  category: string
  targetKey: string
  status: string
  activityId: string | null
  pushSubscriptionId: string | null
  sentAt?: Date
  terminalAt?: Date
  snapshot: Record<string, unknown>
}

let createdRows: CreatedRow[] = []

function buildGroup(
  overrides: Partial<{
    groupType: string
    name: string
    currencyCode: string | null
    currency: string
  }> = {},
): Record<string, unknown> {
  return {
    id: 'group-1',
    name: overrides.name ?? '',
    groupType: overrides.groupType ?? 'FRIEND',
    ledgerId: 'ledger-1',
    ledger: {
      currencyCode:
        overrides.currencyCode === undefined ? 'EUR' : overrides.currencyCode,
      currency: overrides.currency ?? '€',
    },
    members: [
      {
        accountId: 'acct-alice',
        account: {
          id: 'acct-alice',
          name: 'Alice',
          email: 'alice@example.com',
          emailVerified: true,
          isAnonymous: false,
          preference: { locale: 'en-US', timeZone: 'Europe/Berlin' },
        },
        ledgerParticipant: { id: 'lp-alice' },
      },
      {
        accountId: 'acct-bob',
        account: {
          id: 'acct-bob',
          name: 'Bob',
          email: 'bob@example.com',
          emailVerified: true,
          isAnonymous: false,
          preference: null,
        },
        ledgerParticipant: { id: 'lp-bob' },
      },
      {
        accountId: 'acct-anon',
        account: {
          id: 'acct-anon',
          name: 'Anonymous Guest',
          email: 'guest@example.com',
          emailVerified: true,
          isAnonymous: true,
          preference: null,
        },
        ledgerParticipant: null,
      },
      {
        accountId: 'acct-placeholder',
        account: {
          id: 'acct-placeholder',
          name: 'Placeholder Guest',
          email: 'placeholder@link.placeholder.local',
          emailVerified: true,
          isAnonymous: false,
          preference: null,
        },
        ledgerParticipant: null,
      },
      {
        accountId: 'acct-unverified',
        account: {
          id: 'acct-unverified',
          name: 'Unverified',
          email: 'unverified@example.com',
          emailVerified: false,
          isAnonymous: false,
          preference: null,
        },
        ledgerParticipant: null,
      },
    ],
    invitations: [],
  }
}

function balanceExpense() {
  return {
    id: 'expense-1',
    ledgerId: 'ledger-1',
    amount: 5000,
    createdAt: new Date('2026-07-01T00:00:00Z'),
    expenseDate: new Date('2026-07-01T00:00:00Z'),
    expenseTimeZone: 'UTC',
    categoryId: 'general',
    splitMode: 'EVENLY',
    paidBySplitMode: 'BY_AMOUNT',
    originalAmount: null,
    originalCurrency: null,
    conversionRate: null,
    conversionSource: null,
    paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 5000 }],
    paidFor: [
      { ledgerParticipantId: 'lp-alice', shares: 1 },
      { ledgerParticipantId: 'lp-bob', shares: 1 },
    ],
    items: [],
    itemizedRemainder: null,
  }
}

function multiCurrencyExpenses() {
  const base = balanceExpense()
  return [
    {
      ...base,
      id: 'expense-eur',
      amount: 1000,
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 1000 }],
      paidFor: [
        { ledgerParticipantId: 'lp-alice', shares: 1 },
        { ledgerParticipantId: 'lp-bob', shares: 1 },
      ],
    },
    {
      ...base,
      id: 'expense-usd',
      amount: 1000,
      originalAmount: 1200,
      originalCurrency: 'USD',
      conversionRate: 0.8333333333333334,
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ ledgerParticipantId: 'lp-bob', shares: 1200 }],
      paidFor: [
        { ledgerParticipantId: 'lp-alice', shares: 1 },
        { ledgerParticipantId: 'lp-bob', shares: 1 },
      ],
    },
  ]
}

function deliveryRows(): CreatedRow[] {
  return (
    (prismaMock.notificationDelivery.createMany.mock.calls[0]?.[0]?.data as
      | CreatedRow[]
      | undefined) ?? []
  )
}

function callRows(callIndex: number): CreatedRow[] {
  return (
    (prismaMock.notificationDelivery.createMany.mock.calls[callIndex]?.[0]
      ?.data as CreatedRow[] | undefined) ?? []
  )
}

beforeEach(() => {
  jobMocks.insertJobs.mockReset()
  jobMocks.insertJobs.mockResolvedValue([])
  bossMock.getApiBoss.mockReset()
  bossMock.getApiBoss.mockResolvedValue(null)
  createdRows = []

  prismaMock.group.findUnique.mockResolvedValue(buildGroup() as never)
  prismaMock.user.findUnique.mockResolvedValue(null as never)
  prismaMock.expense.findMany.mockResolvedValue([balanceExpense()] as never)
  prismaMock.ledgerParticipant.findMany.mockResolvedValue([
    {
      id: 'lp-alice',
      displayName: null,
      removedAt: null,
      groupMember: {
        account: { id: 'acct-alice', name: 'Alice', image: null },
      },
      invitations: [],
    },
    {
      id: 'lp-bob',
      displayName: null,
      removedAt: null,
      groupMember: {
        account: { id: 'acct-bob', name: 'Bob', image: null },
      },
      invitations: [],
    },
  ] as never)
  prismaMock.notificationDelivery.createMany.mockImplementation((async (args: {
    data: CreatedRow[]
  }) => {
    createdRows = args.data
    return { count: args.data.length }
  }) as never)
  prismaMock.notificationDelivery.findMany.mockImplementation((async (args: {
    where?: {
      eventKey?: string
      channel?: string
      recipientAccountId?: { in?: string[] }
    }
  }) => {
    const where = args?.where ?? {}
    return createdRows
      .filter(
        (row) =>
          row.eventKey === where.eventKey &&
          row.channel === where.channel &&
          (where.recipientAccountId?.in
            ? where.recipientAccountId.in.includes(row.recipientAccountId)
            : true),
      )
      .map((row) => ({ id: row.id }))
  }) as never)
})

describe('planGroupDeletionNotifications', () => {
  it('emails active real-address members (including the actor) for a scheduled deletion with frozen balances and no preference filtering', async () => {
    const ids = await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'scheduled',
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    expect(ids).toHaveLength(2)
    const rows = deliveryRows()
    expect(rows.map((row) => row.recipientAccountId).sort()).toEqual([
      'acct-alice',
      'acct-bob',
    ])
    expect(rows.every((row) => row.channel === 'EMAIL')).toBe(true)
    expect(rows.every((row) => row.status === 'PENDING')).toBe(true)
    expect(rows.every((row) => row.category === 'GROUP_DELETION')).toBe(true)

    const bobRow = rows.find((row) => row.recipientAccountId === 'acct-bob')!
    expect(bobRow.eventKey).toBe(
      'group-deletion:group-1:scheduled:2026-07-09T12:00:00.000Z',
    )
    const snapshot = deliverySnapshotV1Schema.parse(bobRow.snapshot)
    expect(snapshot.kind).toBe('group_deletion')
    if (snapshot.kind !== 'group_deletion') throw new Error('unexpected kind')
    expect(snapshot.event).toBe('scheduled')
    expect(snapshot.group.id).toBe('group-1')
    expect(snapshot.group.displayName).toBe('your friend ledger with Alice')
    expect(snapshot.group.memberCount).toBe(5)
    expect(snapshot.link).toBe('http://localhost:3000/groups/group-1')
    expect(snapshot.actor).toEqual({
      id: 'acct-alice',
      name: 'Alice',
      type: 'ACCOUNT',
    })
    expect(snapshot.scheduledDeletionAt).toBe('2026-07-09T12:00:00.000Z')
    expect(snapshot.unsubscribeCategory).toBeUndefined()
    expect(snapshot.push).toBeUndefined()
    expect(snapshot.balances?.currencyCode).toBe('EUR')
    expect(snapshot.balances?.participants).toEqual(
      expect.arrayContaining([
        { name: 'Alice', netBalance: 2500 },
        { name: 'Bob', netBalance: -2500, isSelf: true },
      ]),
    )
    expect(snapshot.balances?.participants).toHaveLength(5)

    expect(
      prismaMock.accountNotificationPreference.findMany,
    ).not.toHaveBeenCalled()
    expect(prismaMock.accountPreference.findMany).not.toHaveBeenCalled()
    expect(
      prismaMock.group.findUnique.mock.calls[0]?.[0]?.select?.members,
    ).toEqual(
      expect.objectContaining({
        where: { status: 'ACTIVE' },
      }),
    )
    expect(bossMock.getApiBoss).toHaveBeenCalledTimes(1)
    expect(jobMocks.insertJobs).not.toHaveBeenCalled()
  })

  it('enqueues delivery jobs only for persisted email rows, never for IN_APP rows', async () => {
    const boss = {} as SpliitBoss
    bossMock.getApiBoss.mockResolvedValue(boss)

    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'cancelled',
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    const rows = deliveryRows()
    const emailRows = rows.filter((row) => row.channel === 'EMAIL')
    const inAppRows = rows.filter((row) => row.channel === 'IN_APP')
    expect(emailRows).toHaveLength(2)
    expect(inAppRows).toHaveLength(5)
    expect(jobMocks.insertJobs).toHaveBeenCalledTimes(1)
    expect(jobMocks.insertJobs).toHaveBeenCalledWith(
      boss,
      'notification.deliver',
      emailRows.map((row) => ({ deliveryId: row.id })),
      expect.objectContaining({ db: expect.anything() }),
    )
  })

  it('writes cancelled emails plus IN_APP outcome rows for every active member, including anonymous and unverified accounts', async () => {
    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'cancelled',
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    const rows = deliveryRows()
    const emailRows = rows.filter((row) => row.channel === 'EMAIL')
    const inAppRows = rows.filter((row) => row.channel === 'IN_APP')

    expect(emailRows.map((row) => row.recipientAccountId).sort()).toEqual([
      'acct-alice',
      'acct-bob',
    ])
    for (const row of emailRows) {
      expect(row.targetKey).toBe(`account:${row.recipientAccountId}`)
      const snapshot = deliverySnapshotV1Schema.parse(row.snapshot)
      if (snapshot.kind !== 'group_deletion') throw new Error('unexpected kind')
      expect(snapshot.event).toBe('cancelled')
      expect(snapshot.balances).toBeUndefined()
    }

    expect(inAppRows.map((row) => row.recipientAccountId).sort()).toEqual([
      'acct-alice',
      'acct-anon',
      'acct-bob',
      'acct-placeholder',
      'acct-unverified',
    ])
    for (const row of inAppRows) {
      expect(row.category).toBe(GROUP_DELETION_CATEGORY)
      expect(row.channel).toBe('IN_APP')
      expect(row.targetKey).toBe(`account:${row.recipientAccountId}`)
      expect(row.status).toBe('SENT')
      expect(row.sentAt).toBeInstanceOf(Date)
      expect(row.activityId).toBeNull()
      expect(row.pushSubscriptionId).toBeNull()
      expect(row.snapshot.event).toBe('cancelled')
      expect(row.snapshot.groupId).toBe('group-1')
      expect(row.snapshot.groupType).toBe('FRIEND')
      expect(Object.keys(row.snapshot).sort()).toEqual([
        'event',
        'friendName',
        'groupId',
        'groupName',
        'groupType',
      ])
    }
    const bobNotice = inAppRows.find(
      (row) => row.recipientAccountId === 'acct-bob',
    )?.snapshot
    expect(bobNotice).toEqual(
      expect.objectContaining({
        groupName: 'your friend ledger with Alice',
        groupType: 'FRIEND',
        friendName: 'Alice',
      }),
    )
    const aliceNotice = inAppRows.find(
      (row) => row.recipientAccountId === 'acct-alice',
    )?.snapshot
    expect(aliceNotice).toEqual(
      expect.objectContaining({
        groupName: 'your friend ledger with Bob',
        groupType: 'FRIEND',
        friendName: 'Bob',
      }),
    )

    expect(prismaMock.expense.findMany).not.toHaveBeenCalled()
    expect(prismaMock.notificationDelivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          eventKey: 'group-deletion:group-1:cancelled:2026-07-09T12:00:00.000Z',
          channel: NotificationChannel.EMAIL,
        }),
      }),
    )
  })

  it('uses distinct event keys for separate cancellations of the same group', async () => {
    const firstDeadline = new Date('2026-07-09T12:00:00.000Z')
    const secondDeadline = new Date('2026-07-20T12:00:00.000Z')

    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'cancelled',
      scheduledDeletionAt: firstDeadline,
    })
    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'cancelled',
      scheduledDeletionAt: secondDeadline,
    })

    expect(callRows(0).length).toBeGreaterThan(0)
    expect(callRows(1).length).toBeGreaterThan(0)
    const firstKeys = new Set(callRows(0).map((row) => row.eventKey))
    const secondKeys = new Set(callRows(1).map((row) => row.eventKey))
    expect(firstKeys.size).toBe(1)
    expect(secondKeys.size).toBe(1)
    const [firstKey] = [...firstKeys]
    const [secondKey] = [...secondKeys]
    expect(firstKey).not.toBe(secondKey)
  })

  it('handles a deleted actor and custom currency symbol on the final deletion notices', async () => {
    prismaMock.group.findUnique.mockResolvedValue(
      buildGroup({ currencyCode: null, currency: 'US$' }) as never,
    )
    prismaMock.user.findUnique.mockResolvedValue(null as never)

    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-deleted',
      event: 'deleted',
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    const rows = deliveryRows()
    const emailRows = rows.filter((row) => row.channel === 'EMAIL')
    const inAppRows = rows.filter((row) => row.channel === 'IN_APP')
    expect(emailRows).toHaveLength(2)
    expect(inAppRows).toHaveLength(5)

    const bobEmail = emailRows.find(
      (row) => row.recipientAccountId === 'acct-bob',
    )!
    const snapshot = deliverySnapshotV1Schema.parse(bobEmail.snapshot)
    if (snapshot.kind !== 'group_deletion') throw new Error('unexpected kind')
    expect(snapshot.event).toBe('deleted')
    expect(snapshot.actor).toBeNull()
    expect(snapshot.link).toBe('http://localhost:3000/groups')
    expect(snapshot.group.displayName).toBe('your friend ledger with Alice')
    expect(snapshot.balances?.currencyCode).toBeNull()
    expect(snapshot.balances?.currency).toBe('US$')
    expect(snapshot.balances?.participants).toEqual(
      expect.arrayContaining([
        { name: 'Alice', netBalance: 2500 },
        { name: 'Bob', netBalance: -2500, isSelf: true },
      ]),
    )
    expect(prismaMock.user.findUnique).toHaveBeenCalledWith({
      where: { id: 'acct-deleted' },
      select: { name: true },
    })

    for (const row of inAppRows) {
      expect(row.snapshot).toEqual({
        event: 'deleted',
        groupId: 'group-1',
        groupName: expect.any(String),
        groupType: 'FRIEND',
        friendName: expect.any(String),
      })
      expect(row.status).toBe('SENT')
      expect(row.sentAt).toBeInstanceOf(Date)
    }
    expect(
      inAppRows.find((row) => row.recipientAccountId === 'acct-bob')?.snapshot
        .friendName,
    ).toBe('Alice')
    expect(
      inAppRows.find((row) => row.recipientAccountId === 'acct-alice')?.snapshot
        .friendName,
    ).toBe('Bob')
  })

  it('omits friendName when a friend ledger has no peer or pending name', async () => {
    const group = buildGroup()
    const members = group.members as Array<{ accountId: string }>
    prismaMock.group.findUnique.mockResolvedValue({
      ...group,
      members: members.filter((member) => member.accountId === 'acct-alice'),
      invitations: [],
    } as never)

    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'cancelled',
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    const aliceNotice = deliveryRows().find(
      (row) =>
        row.channel === 'IN_APP' && row.recipientAccountId === 'acct-alice',
    )
    expect(aliceNotice?.snapshot).toEqual({
      event: 'cancelled',
      groupId: 'group-1',
      groupName: 'your friend ledger',
      groupType: 'FRIEND',
    })
    expect(aliceNotice?.snapshot).not.toHaveProperty('friendName')
    expect(Object.keys(aliceNotice?.snapshot ?? {}).sort()).toEqual([
      'event',
      'groupId',
      'groupName',
      'groupType',
    ])
  })

  it('falls back to the pending temporary name for friendName and includes GROUP type for regular groups', async () => {
    const group = buildGroup({ name: 'Trip', groupType: 'GROUP' })
    const members = group.members as Array<{ accountId: string }>
    prismaMock.group.findUnique.mockResolvedValue({
      ...group,
      members: members.filter((member) => member.accountId === 'acct-alice'),
      invitations: [{ temporaryName: 'Charlie' }],
    } as never)

    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'cancelled',
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    const aliceNotice = deliveryRows().find(
      (row) =>
        row.channel === 'IN_APP' && row.recipientAccountId === 'acct-alice',
    )
    expect(aliceNotice?.snapshot).toEqual({
      event: 'cancelled',
      groupId: 'group-1',
      groupName: 'Trip',
      groupType: 'GROUP',
    })
    expect(aliceNotice?.snapshot).not.toHaveProperty('friendName')

    const friendGroup = buildGroup()
    const friendMembers = friendGroup.members as Array<{ accountId: string }>
    prismaMock.group.findUnique.mockResolvedValue({
      ...friendGroup,
      members: friendMembers.filter(
        (member) => member.accountId === 'acct-alice',
      ),
      invitations: [{ temporaryName: 'Charlie' }],
    } as never)

    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'cancelled',
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    const friendNotice = callRows(1).find(
      (row) =>
        row.channel === 'IN_APP' && row.recipientAccountId === 'acct-alice',
    )
    expect(friendNotice?.snapshot).toEqual({
      event: 'cancelled',
      groupId: 'group-1',
      groupName: 'your friend ledger with Charlie',
      groupType: 'FRIEND',
      friendName: 'Charlie',
    })
  })

  it('attaches non-zero original-currency buckets when converted balances cancel out', async () => {
    prismaMock.expense.findMany.mockResolvedValue(
      multiCurrencyExpenses() as never,
    )

    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'scheduled',
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    const bobEmail = deliveryRows().find(
      (row) => row.recipientAccountId === 'acct-bob',
    )!
    const snapshot = deliverySnapshotV1Schema.parse(bobEmail.snapshot)
    if (snapshot.kind !== 'group_deletion') throw new Error('unexpected kind')

    expect(snapshot.balances?.participants).toEqual(
      expect.arrayContaining([
        { name: 'Alice', netBalance: 0 },
        { name: 'Bob', netBalance: 0, isSelf: true },
      ]),
    )
    expect(snapshot.currencyBalances).toEqual(
      expect.arrayContaining([
        {
          currencyCode: 'EUR',
          currency: '€',
          participants: expect.arrayContaining([
            { name: 'Alice', netBalance: 500 },
            { name: 'Bob', netBalance: -500, isSelf: true },
          ]),
        },
        {
          currencyCode: 'USD',
          participants: expect.arrayContaining([
            { name: 'Alice', netBalance: -600 },
            { name: 'Bob', netBalance: 600, isSelf: true },
          ]),
        },
      ]),
    )
    expect(snapshot.currencyBalances).toHaveLength(2)
    const usdBucket = snapshot.currencyBalances?.find(
      (bucket) => bucket.currencyCode === 'USD',
    )
    expect(usdBucket?.currency).toBeUndefined()
  })

  it('never leaks a pending invitation email into the snapshot or rendered email', async () => {
    const secretEmail = 'pending-invitee@example.com'
    prismaMock.expense.findMany.mockResolvedValue([
      {
        ...balanceExpense(),
        id: 'expense-pending',
        amount: 3000,
        paidByList: [{ ledgerParticipantId: 'lp-alice', shares: 3000 }],
        paidFor: [
          { ledgerParticipantId: 'lp-alice', shares: 1 },
          { ledgerParticipantId: 'lp-bob', shares: 1 },
          { ledgerParticipantId: 'lp-pending', shares: 1 },
        ],
      },
    ] as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      {
        id: 'lp-alice',
        displayName: null,
        removedAt: null,
        groupMember: {
          account: { id: 'acct-alice', name: 'Alice', image: null },
        },
        invitations: [],
      },
      {
        id: 'lp-bob',
        displayName: null,
        removedAt: null,
        groupMember: {
          account: { id: 'acct-bob', name: 'Bob', image: null },
        },
        invitations: [],
      },
      {
        id: 'lp-pending',
        displayName: null,
        removedAt: null,
        groupMember: null,
        invitations: [{ email: secretEmail, temporaryName: null }],
      },
    ] as never)

    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'scheduled',
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    const aliceEmail = deliveryRows().find(
      (row) => row.recipientAccountId === 'acct-alice',
    )!
    const snapshot = deliverySnapshotV1Schema.parse(aliceEmail.snapshot)
    if (snapshot.kind !== 'group_deletion') throw new Error('unexpected kind')
    expect(snapshot.balances?.participants).toEqual(
      expect.arrayContaining([{ name: 'Participant', netBalance: -1000 }]),
    )
    expect(JSON.stringify(snapshot)).not.toContain(secretEmail)

    prismaMock.user.findUnique.mockResolvedValue({
      email: 'alice@example.com',
      emailVerified: true,
    } as never)
    sendEmailMock.mockClear()
    await emailDeliverySender.send({
      deliveryId: 'delivery-pending-invite-privacy',
      snapshot,
      recipientAccountId: 'acct-alice',
    })
    const message = sendEmailMock.mock.calls[0]?.[0]
    expect(message).toBeDefined()
    expect(message?.text).not.toContain(secretEmail)
    expect(message?.html).not.toContain(secretEmail)
    expect(message?.text).toContain('Participant owes €10.00')
  })

  it('marks scheduled archival notices as archive lifecycle for email and keeps snapshots schema-valid', async () => {
    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'scheduled',
      archive: true,
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    const rows = deliveryRows()
    expect(rows.every((row) => row.channel === 'EMAIL')).toBe(true)
    for (const row of rows) {
      const snapshot = deliverySnapshotV1Schema.parse(row.snapshot)
      if (snapshot.kind !== 'group_deletion') throw new Error('unexpected kind')
      expect(snapshot.event).toBe('scheduled')
      expect(snapshot.archive).toBe(true)
      expect(snapshot.link).toBe('http://localhost:3000/groups/group-1')
    }
    expect(rows[0]?.eventKey).toBe(
      'group-deletion:group-1:scheduled:2026-07-09T12:00:00.000Z',
    )
  })

  it('marks cancelled archival notices and in-app outcomes as archive lifecycle', async () => {
    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'cancelled',
      archive: true,
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    const rows = deliveryRows()
    const emailRows = rows.filter((row) => row.channel === 'EMAIL')
    const inAppRows = rows.filter((row) => row.channel === 'IN_APP')
    expect(emailRows).toHaveLength(2)
    expect(inAppRows).toHaveLength(5)
    for (const row of emailRows) {
      const snapshot = deliverySnapshotV1Schema.parse(row.snapshot)
      if (snapshot.kind !== 'group_deletion') throw new Error('unexpected kind')
      expect(snapshot.event).toBe('cancelled')
      expect(snapshot.archive).toBe(true)
    }
    for (const row of inAppRows) {
      expect(row.snapshot).toMatchObject({
        event: 'cancelled',
        archive: true,
        groupType: 'FRIEND',
      })
    }
  })

  it('writes an archived final outcome instead of a false permanent-deletion notice', async () => {
    await planGroupDeletionNotifications(tx, {
      groupId: 'group-1',
      actorAccountId: 'acct-alice',
      event: 'archived',
      archive: true,
      scheduledDeletionAt: new Date('2026-07-09T12:00:00.000Z'),
    })

    const rows = deliveryRows()
    const emailRows = rows.filter((row) => row.channel === 'EMAIL')
    const inAppRows = rows.filter((row) => row.channel === 'IN_APP')
    expect(emailRows).toHaveLength(2)
    expect(inAppRows).toHaveLength(5)
    for (const row of emailRows) {
      const snapshot = deliverySnapshotV1Schema.parse(row.snapshot)
      if (snapshot.kind !== 'group_deletion') throw new Error('unexpected kind')
      expect(snapshot.event).toBe('archived')
      expect(snapshot.archive).toBe(true)
      expect(snapshot.link).toBe('http://localhost:3000/groups/group-1')
    }
    for (const row of inAppRows) {
      expect(row.snapshot).toMatchObject({
        event: 'archived',
        archive: true,
        groupType: 'FRIEND',
      })
      expect(row.status).toBe('SENT')
    }
    expect(emailRows[0]?.eventKey).toBe(
      'group-deletion:group-1:archived:2026-07-09T12:00:00.000Z',
    )
  })
})
