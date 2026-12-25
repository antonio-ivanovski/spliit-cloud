import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { GroupInvitationStatus, prisma } from '@spliit/db'

import { getGroupBalances, hasUnsettledBalances } from '../lib/api/balances'
import { createFriendLedger } from '../lib/api/friends'
import {
  finalizeDueGroupDeletion,
  scheduleGroupDeletion,
} from '../lib/api/group-deletion'
import { executeAccountDeletion } from '../lib/auth/account-deletion'
import { groupsRouter } from '../trpc/routers/groups'
import { sharedExpensesRouter } from '../trpc/routers/sharedExpenses'
import { checkDbConnection, testRunId } from './setup'

vi.mock('../lib/api/boss', () => ({
  getApiBoss: async () => null,
  getApiBossForWrite: async () => ({}),
}))

vi.mock('../lib/mail/send', () => ({
  sendEmail: vi.fn(async () => undefined),
}))

await checkDbConnection()

describe('Friend ledger lifecycle — real DB', () => {
  const runId = testRunId()
  const createdAccountIds = new Set<string>()
  const trackedGroupIds = new Set<string>()
  const trackedLedgerIds = new Set<string>()
  const trackedSharedExpenseIds = new Set<string>()

  function emailFor(accountId: string) {
    return `${accountId}@test.example`
  }

  function authFor(accountId: string, name: string) {
    return {
      auth: {
        session: { id: `sess-${accountId}`, createdAt: new Date() },
        user: {
          id: accountId,
          email: emailFor(accountId),
          emailVerified: true,
          name,
          image: null,
        },
      },
    } as never
  }

  function groupsCaller(accountId: string, name: string) {
    return groupsRouter.createCaller(authFor(accountId, name))
  }

  function sharedCaller(accountId: string, name: string) {
    return sharedExpensesRouter.createCaller(authFor(accountId, name))
  }

  async function createAccounts(entries: Array<{ id: string; name: string }>) {
    for (const entry of entries) {
      createdAccountIds.add(entry.id)
      await prisma.user.create({
        data: {
          id: entry.id,
          email: emailFor(entry.id),
          emailVerified: true,
          name: entry.name,
        },
      })
    }
  }

  async function makeFriendLedger(a: string, b: string) {
    const result = await createFriendLedger({
      callerAccountId: a,
      peer: { accountId: b },
      currency: '$',
      currencyCode: 'USD',
    })
    trackedGroupIds.add(result.groupId)
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: result.groupId },
      include: {
        ledger: true,
        members: { include: { ledgerParticipant: true } },
      },
    })
    trackedLedgerIds.add(group.ledgerId)
    const participantByAccount = new Map(
      group.members.map((member) => [
        member.accountId,
        member.ledgerParticipant!.id,
      ]),
    )
    return {
      groupId: result.groupId,
      ledgerId: group.ledgerId,
      participantByAccount,
    }
  }

  async function createSharedExpense(args: {
    callerId: string
    callerName: string
    friendId: string
    friendName: string
  }) {
    const draft = await sharedCaller(args.callerId, args.callerName).startDraft(
      {
        requestId: crypto.randomUUID(),
        friendAccountIds: [args.friendId],
      },
    )
    trackedLedgerIds.add(draft.ledgerId)
    trackedSharedExpenseIds.add(draft.id)
    const callerSharedParticipant = draft.participants.find(
      (participant) => participant.accountId === args.callerId,
    )!
    const friendSharedParticipant = draft.participants.find(
      (participant) => participant.accountId === args.friendId,
    )!
    await sharedCaller(args.callerId, args.callerName).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: {
        title: 'Shared dinner',
        amount: 1000,
        paidByList: [
          {
            participant: callerSharedParticipant.id,
            shares: 1000,
          },
        ],
        paidBySplitMode: 'BY_AMOUNT',
        isMultiPayer: false,
        paidFor: [
          { participant: callerSharedParticipant.id, shares: 1 },
          { participant: friendSharedParticipant.id, shares: 1 },
        ],
        category: 'general',
        splitMode: 'EVENLY',
        expenseDate: new Date('2026-12-20T10:00:00.000Z').toISOString(),
        expenseTimeZone: 'UTC',
        documents: [],
        recurrenceRule: 'NONE',
      } as never,
    })
    return { sharedExpenseId: draft.id, ledgerId: draft.ledgerId }
  }

  async function createNativeSettlement(args: {
    ledgerId: string
    payerParticipantId: string
    receiverParticipantId: string
    amount: number
  }) {
    return prisma.expense.create({
      data: {
        id: crypto.randomUUID(),
        ledgerId: args.ledgerId,
        title: 'Settlement',
        categoryId: 'settlement',
        amount: args.amount,
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: {
          createMany: {
            data: [
              {
                ledgerParticipantId: args.payerParticipantId,
                shares: args.amount,
              },
            ],
          },
        },
        splitMode: 'EVENLY',
        paidFor: {
          createMany: {
            data: [
              {
                ledgerParticipantId: args.receiverParticipantId,
                shares: 1,
              },
            ],
          },
        },
        expenseDate: new Date('2026-12-21T10:00:00.000Z'),
        expenseTimeZone: 'UTC',
      },
    })
  }

  async function queueAccountDeletion(args: {
    accountId: string
    name: string
    keepDisplayName?: boolean
    settleBalances?: boolean
  }) {
    await prisma.accountDeletionRequest.create({
      data: {
        accountId: args.accountId,
        emailSnapshot: emailFor(args.accountId),
        displayNameSnapshot: args.name,
        keepDisplayName: args.keepDisplayName ?? false,
        settleBalances: args.settleBalances ?? true,
        executeAt: new Date(0),
        status: 'PENDING',
      },
    })
  }

  beforeAll(async () => {
    const accounts = [
      'acct-life-a',
      'acct-life-b',
      'acct-life-c',
      'acct-life-d',
      'acct-life-e',
      'acct-life-f',
      'acct-life-g',
      'acct-life-h',
    ].map((prefix) => `${prefix}-${runId}`)
    await createAccounts(
      accounts.map((id, index) => ({ id, name: `Lifecycle ${index}` })),
    )
  })

  afterAll(async () => {
    for (const sharedExpenseId of trackedSharedExpenseIds) {
      await prisma.sharedExpense
        .delete({ where: { id: sharedExpenseId } })
        .catch(() => {})
    }
    for (const ledgerId of trackedLedgerIds) {
      await prisma.ledger.delete({ where: { id: ledgerId } }).catch(() => {})
    }
    for (const groupId of trackedGroupIds) {
      await prisma.group.delete({ where: { id: groupId } }).catch(() => {})
    }
    await prisma.accountDeletionRequest
      .deleteMany({ where: { accountId: { endsWith: runId } } })
      .catch(() => {})
    for (const accountId of createdAccountIds) {
      await prisma.user.delete({ where: { id: accountId } }).catch(() => {})
    }
  })

  it('archives a settled shared-history friend ledger, preserves its settlement, and restores on reuse', async () => {
    const a = `acct-life-a-${runId}`
    const b = `acct-life-b-${runId}`
    const pair = await makeFriendLedger(a, b)
    await createSharedExpense({
      callerId: a,
      callerName: 'Lifecycle 0',
      friendId: b,
      friendName: 'Lifecycle 1',
    })

    const aParticipant = pair.participantByAccount.get(a)!
    const bParticipant = pair.participantByAccount.get(b)!
    expect(hasUnsettledBalances(await getGroupBalances(pair.groupId))).toBe(
      true,
    )
    await expect(
      groupsCaller(a, 'Lifecycle 0').getDetails({ groupId: pair.groupId }),
    ).resolves.toMatchObject({
      friendLedgerLifecycle: { hasSharedHistory: true, isSettled: false },
    })

    await expect(
      groupsCaller(a, 'Lifecycle 0').delete({ groupId: pair.groupId }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    await expect(
      groupsCaller(a, 'Lifecycle 0').archive({
        groupId: pair.groupId,
        archived: true,
        force: true,
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    await expect(
      prisma.expense.count({ where: { ledgerId: pair.ledgerId } }),
    ).resolves.toBe(0)

    // A real native settlement offsets the derived shared obligation.
    const settlement = await createNativeSettlement({
      ledgerId: pair.ledgerId,
      payerParticipantId: bParticipant,
      receiverParticipantId: aParticipant,
      amount: 500,
    })
    const document = await prisma.expenseDocument.create({
      data: {
        id: `doc-life-${runId}`,
        url: 'https://example.com/life.pdf',
        fileName: 'life.pdf',
        ledgerId: pair.ledgerId,
        expenseId: settlement.id,
      },
    })
    expect(hasUnsettledBalances(await getGroupBalances(pair.groupId))).toBe(
      false,
    )
    await expect(
      groupsCaller(a, 'Lifecycle 0').getDetails({ groupId: pair.groupId }),
    ).resolves.toMatchObject({
      friendLedgerLifecycle: { hasSharedHistory: true, isSettled: true },
    })
    const recurringSeries = await prisma.recurringExpenseSeries.create({
      data: {
        id: `series-life-${runId}`,
        ledgerId: pair.ledgerId,
        timeZone: 'UTC',
        anchorTimeMinutes: 0,
        frequency: 'MONTHLY',
        interval: 1,
        anchorDate: new Date('2026-12-20T00:00:00.000Z'),
        nextOccurrenceDate: new Date('2027-01-20T00:00:00.000Z'),
        template: {},
      },
    })

    await scheduleGroupDeletion({
      groupId: pair.groupId,
      actorAccountId: a,
    })
    const scheduled = await prisma.group.findUniqueOrThrow({
      where: { id: pair.groupId },
    })
    expect(scheduled.scheduledDeletionAt).not.toBeNull()

    await expect(
      finalizeDueGroupDeletion(pair.groupId, {
        now: new Date(Date.now() + 8 * 24 * 60 * 60 * 1000),
        boss: null,
      }),
    ).resolves.toEqual({ finalized: true })

    const archived = await prisma.group.findUniqueOrThrow({
      where: { id: pair.groupId },
      include: { ledger: true },
    })
    expect(archived.archived).toBe(true)
    expect(archived.ledgerId).toBe(pair.ledgerId)
    expect(archived.scheduledDeletionAt).toBeNull()
    expect(archived.deletionRequestedAt).toBeNull()
    expect(archived.deletionRequestedById).toBeNull()
    await expect(
      prisma.expense.findUnique({ where: { id: settlement.id } }),
    ).resolves.toMatchObject({ id: settlement.id, amount: 500 })
    await expect(
      prisma.expense.count({ where: { ledgerId: pair.ledgerId } }),
    ).resolves.toBe(1)
    await expect(
      prisma.expenseDocument.findUnique({ where: { id: document.id } }),
    ).resolves.not.toBeNull()
    await expect(
      prisma.sharedExpense.count({
        where: {
          participants: { some: { accountId: a } },
        },
      }),
    ).resolves.toBe(1)
    expect(hasUnsettledBalances(await getGroupBalances(pair.groupId))).toBe(
      false,
    )
    await expect(
      prisma.recurringExpenseSeries.findUniqueOrThrow({
        where: { id: recurringSeries.id },
      }),
    ).resolves.toMatchObject({ status: 'PAUSED' })

    // Explicit unarchive works through the archive procedure.
    await expect(
      groupsCaller(a, 'Lifecycle 0').archive({
        groupId: pair.groupId,
        archived: false,
      }),
    ).resolves.toMatchObject({
      group: { id: pair.groupId, archived: false },
    })

    // Re-archiving and creating the friend pair again restores the existing
    // ledger with its zeroed balance instead of creating a fresh empty ledger
    // that resurrects old debt.
    await expect(
      groupsCaller(a, 'Lifecycle 0').archive({
        groupId: pair.groupId,
        archived: true,
      }),
    ).resolves.toMatchObject({
      group: { id: pair.groupId, archived: true },
    })
    await expect(
      createFriendLedger({
        callerAccountId: a,
        peer: { accountId: b },
        currency: '$',
        currencyCode: 'USD',
      }),
    ).resolves.toEqual({ groupId: pair.groupId, existed: true })
    const restored = await prisma.group.findUniqueOrThrow({
      where: { id: pair.groupId },
    })
    expect(restored.archived).toBe(false)
    expect(restored.ledgerId).toBe(pair.ledgerId)
    await expect(
      prisma.expense.count({ where: { ledgerId: pair.ledgerId } }),
    ).resolves.toBe(1)
    expect(hasUnsettledBalances(await getGroupBalances(pair.groupId))).toBe(
      false,
    )

    // A group still pending scheduled deletion is never restored by reuse.
    await prisma.group.update({
      where: { id: pair.groupId },
      data: {
        archived: true,
        scheduledDeletionAt: new Date(Date.now() + 86_400_000),
      },
    })
    await expect(
      createFriendLedger({
        callerAccountId: a,
        peer: { accountId: b },
        currency: '$',
        currencyCode: 'USD',
      }),
    ).resolves.toEqual({ groupId: pair.groupId, existed: true })
    const stillScheduled = await prisma.group.findUniqueOrThrow({
      where: { id: pair.groupId },
    })
    expect(stillScheduled.archived).toBe(true)
    expect(stillScheduled.scheduledDeletionAt).not.toBeNull()
  })

  it('keeps archive intent when shared history disappears mid-grace and emits archive notices', async () => {
    const g = `acct-life-g-${runId}`
    const h = `acct-life-h-${runId}`
    const pair = await makeFriendLedger(g, h)
    const shared = await createSharedExpense({
      callerId: g,
      callerName: 'Lifecycle 6',
      friendId: h,
      friendName: 'Lifecycle 7',
    })
    const gParticipant = pair.participantByAccount.get(g)!
    const hParticipant = pair.participantByAccount.get(h)!
    await createNativeSettlement({
      ledgerId: pair.ledgerId,
      payerParticipantId: hParticipant,
      receiverParticipantId: gParticipant,
      amount: 500,
    })

    await scheduleGroupDeletion({
      groupId: pair.groupId,
      actorAccountId: g,
    })
    const scheduled = await prisma.group.findUniqueOrThrow({
      where: { id: pair.groupId },
    })
    expect(scheduled.scheduledDeletionAt).not.toBeNull()
    expect(scheduled.archived).toBe(true)

    // Simulate the last shared obligation disappearing during the grace
    // period (for example via participant removal). The persisted archive
    // intent must still archive rather than hard-delete the ledger.
    await prisma.sharedExpenseParticipant.updateMany({
      where: { sharedExpenseId: shared.sharedExpenseId },
      data: { removedAt: new Date() },
    })
    await expect(
      prisma.sharedExpense.count({
        where: {
          id: shared.sharedExpenseId,
          participants: {
            some: { accountId: g, removedAt: null },
          },
        },
      }),
    ).resolves.toBe(0)

    await expect(
      finalizeDueGroupDeletion(pair.groupId, {
        now: new Date(Date.now() + 8 * 24 * 60 * 60 * 1000),
        boss: null,
      }),
    ).resolves.toEqual({ finalized: true })

    const archived = await prisma.group.findUniqueOrThrow({
      where: { id: pair.groupId },
    })
    expect(archived.archived).toBe(true)
    expect(archived.scheduledDeletionAt).toBeNull()
    await expect(
      prisma.ledger.findUnique({ where: { id: pair.ledgerId } }),
    ).resolves.not.toBeNull()
    await expect(
      prisma.expense.count({ where: { ledgerId: pair.ledgerId } }),
    ).resolves.toBe(1)

    const notices = await prisma.notificationDelivery.findMany({
      where: { recipientAccountId: g, category: 'GROUP_DELETION' },
      select: { channel: true, snapshot: true },
    })
    const snapshots = notices.map(
      (notice) => notice.snapshot as Record<string, unknown>,
    )
    expect(snapshots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'scheduled', archive: true }),
        expect.objectContaining({ event: 'archived', archive: true }),
      ]),
    )
    expect(snapshots.some((snapshot) => snapshot.event === 'deleted')).toBe(
      false,
    )
  })

  it('preserves anonymized shared history when a last-member account erasure archives the pair ledger', async () => {
    const c = `acct-life-c-${runId}`
    const d = `acct-life-d-${runId}`
    const pair = await makeFriendLedger(c, d)
    const shared = await createSharedExpense({
      callerId: c,
      callerName: 'Lifecycle 2',
      friendId: d,
      friendName: 'Lifecycle 3',
    })
    // The peer left earlier; only the erasing account remains active.
    await prisma.groupMember.updateMany({
      where: { groupId: pair.groupId, accountId: d },
      data: { status: 'LEFT', leftAt: new Date() },
    })
    const cParticipant = pair.participantByAccount.get(c)!
    await queueAccountDeletion({
      accountId: c,
      name: 'Lifecycle 2',
      settleBalances: true,
    })

    await expect(executeAccountDeletion(c, null, new Date())).resolves.toEqual({
      executed: true,
    })

    const archived = await prisma.group.findUniqueOrThrow({
      where: { id: pair.groupId },
    })
    expect(archived.archived).toBe(true)
    await expect(
      prisma.ledger.findUnique({ where: { id: pair.ledgerId } }),
    ).resolves.not.toBeNull()
    // No fabricated native settlement rows for derived shared obligations.
    await expect(
      prisma.expense.count({ where: { ledgerId: pair.ledgerId } }),
    ).resolves.toBe(0)

    const anonymized = await prisma.ledgerParticipant.findUniqueOrThrow({
      where: { id: cParticipant },
    })
    expect(anonymized.kind).toBe('UNLINKED_PARTICIPANT')
    expect(anonymized.displayName).toBe('Deleted member')
    expect(anonymized.groupMemberId).toBeNull()

    const sharedExpense = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: shared.sharedExpenseId },
      include: { participants: true },
    })
    expect(sharedExpense.expenseId).not.toBeNull()
    const erasedSharedParticipant = sharedExpense.participants.find(
      (participant) => participant.accountId === null,
    )
    expect(erasedSharedParticipant?.removedAt).not.toBeNull()
    await expect(
      prisma.user.findUnique({ where: { id: c } }),
    ).resolves.toBeNull()

    const request = await prisma.accountDeletionRequest.findUniqueOrThrow({
      where: { accountId: c },
    })
    expect(request.status).toBe('EXECUTED')
    expect(request.emailSnapshot).toBe('deleted@account.placeholder.local')
    expect(request.displayNameSnapshot).toBe('Deleted member')
    expect(request.displayNameOverride).toBeNull()

    // Reusing the old pair after erasure must not restore the archived,
    // memberless group or resurrect the deleted account.
    await expect(
      createFriendLedger({
        callerAccountId: d,
        peer: { accountId: c },
        currency: '$',
        currencyCode: 'USD',
      }),
    ).resolves.toEqual({ groupId: pair.groupId, existed: true })
    const afterReuseAttempt = await prisma.group.findUniqueOrThrow({
      where: { id: pair.groupId },
    })
    expect(afterReuseAttempt.archived).toBe(true)
    await expect(
      prisma.groupMember.count({
        where: { groupId: pair.groupId, status: 'ACTIVE' },
      }),
    ).resolves.toBe(0)
    await expect(
      prisma.user.findUnique({ where: { id: c } }),
    ).resolves.toBeNull()
  })

  it('revokes and anonymizes pending invitations addressed to an erased account', async () => {
    const e = `acct-life-e-${runId}`
    const f = `acct-life-f-${runId}`
    const groupResult = await groupsCaller(f, 'Lifecycle 5').create({
      requestId: crypto.randomUUID(),
      groupFormValues: {
        name: `Invite ${runId}`,
        currency: '$',
        currencyCode: 'USD',
        participants: [{ name: 'Lifecycle 5' }],
      },
    })
    trackedGroupIds.add(groupResult.groupId)
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: groupResult.groupId },
    })
    trackedLedgerIds.add(group.ledgerId)
    const invitation = await prisma.groupInvitation.create({
      data: {
        id: `invite-life-${runId}`,
        groupId: groupResult.groupId,
        type: 'EMAIL',
        email: emailFor(e),
        temporaryName: 'Lifecycle 4',
        invitedById: f,
        status: GroupInvitationStatus.PENDING,
      },
    })
    await prisma.activity.create({
      data: {
        id: `activity-life-invite-${runId}`,
        ledgerId: group.ledgerId,
        type: 'INVITATION_CREATED',
        actorType: 'ACCOUNT',
        actorId: f,
        subjectType: 'INVITATION',
        subjectId: invitation.id,
        data: {
          kind: 'invitation',
          displayLabel: emailFor(e),
        },
      },
    })
    await queueAccountDeletion({ accountId: e, name: 'Lifecycle 4' })

    await expect(executeAccountDeletion(e, null, new Date())).resolves.toEqual({
      executed: true,
    })

    const scrubbed = await prisma.groupInvitation.findUniqueOrThrow({
      where: { id: invitation.id },
    })
    expect(scrubbed.status).toBe(GroupInvitationStatus.REVOKED)
    expect(scrubbed.email).toBe('deleted@account.placeholder.local')
    expect(scrubbed.temporaryName).toBe('Deleted member')
    const activity = await prisma.activity.findUniqueOrThrow({
      where: { id: `activity-life-invite-${runId}` },
    })
    expect((activity.data as Record<string, unknown>).displayLabel).toBe(
      'Deleted member',
    )
  })
})
