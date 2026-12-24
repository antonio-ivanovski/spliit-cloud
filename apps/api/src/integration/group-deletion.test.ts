import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { prisma } from '@spliit/db'

import {
  deleteGroup,
  finalizeDueGroupDeletion,
} from '../lib/api/group-deletion'
import { friendsRouter } from '../trpc/routers/friends'
import { groupsRouter } from '../trpc/routers/groups'
import { checkDbConnection, testRunId } from './setup'

await checkDbConnection()

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000

describe('Group deletion lifecycle — real DB', () => {
  const runId = testRunId()
  const callerId = `acct-gd-caller-${runId}`
  const callerEmail = `gd-caller-${runId}@test.example`
  const peerId = `acct-gd-peer-${runId}`
  const peerEmail = `gd-peer-${runId}@test.example`
  const createdAccountIds = [callerId, peerId]
  const trackedGroupIds: string[] = []
  const trackedLedgerIds: string[] = []

  function authFor(accountId: string, email: string, name: string) {
    return {
      auth: {
        session: { id: `sess-${accountId}` },
        user: { id: accountId, email, emailVerified: true, name },
      },
    } as never
  }

  function groupsCaller(accountId: string, email: string, name: string) {
    return groupsRouter.createCaller(authFor(accountId, email, name))
  }

  beforeAll(async () => {
    for (const [id, email, name] of [
      [callerId, callerEmail, 'Caller'],
      [peerId, peerEmail, 'Peer'],
    ] as const) {
      await prisma.user.create({
        data: { id, email, emailVerified: true, name },
      })
    }
  })

  afterAll(async () => {
    for (const groupId of trackedGroupIds) {
      await prisma.group.delete({ where: { id: groupId } }).catch(() => {})
    }
    for (const ledgerId of trackedLedgerIds) {
      await prisma.ledger.delete({ where: { id: ledgerId } }).catch(() => {})
    }
    for (const accountId of createdAccountIds) {
      await prisma.user.delete({ where: { id: accountId } }).catch(() => {})
    }
  })

  async function createFriendLedger() {
    const result = await friendsRouter
      .createCaller(authFor(callerId, callerEmail, 'Caller'))
      .create({
        requestId: crypto.randomUUID(),
        friendFormValues: {
          peerAccountId: peerId,
          currency: '$',
          currencyCode: 'USD',
        },
      })
    const groupId = result.groupId
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
      include: {
        ledger: true,
        members: { include: { ledgerParticipant: true } },
      },
    })
    trackedGroupIds.push(groupId)
    trackedLedgerIds.push(group.ledgerId)
    const callerParticipantId = group.members.find(
      (member) => member.accountId === callerId,
    )!.ledgerParticipant!.id
    const peerParticipantId = group.members.find(
      (member) => member.accountId === peerId,
    )!.ledgerParticipant!.id
    return {
      groupId,
      ledgerId: group.ledgerId,
      callerParticipantId,
      peerParticipantId,
    }
  }

  it('schedules with unsettled balances, cancels writes back open, finalizes at deadline, and allows recreation', async () => {
    const { groupId, ledgerId, callerParticipantId, peerParticipantId } =
      await createFriendLedger()
    const caller = groupsCaller(callerId, callerEmail, 'Caller')

    const expenseInput = (title: string, amount: number) => ({
      requestId: crypto.randomUUID(),
      groupId,
      expense: {
        title,
        amount,
        paidByList: [{ participant: callerParticipantId, shares: amount }],
        paidBySplitMode: 'BY_AMOUNT' as const,
        isMultiPayer: false,
        paidFor: [
          { participant: callerParticipantId, shares: 1 },
          { participant: peerParticipantId, shares: 1 },
        ],
        category: 'general',
        splitMode: 'EVENLY' as const,
        expenseDate: new Date().toISOString(),
        expenseTimeZone: 'UTC',
        documents: [],
        recurrenceRule: 'NONE' as const,
      },
    })
    await caller.expenses.create(expenseInput('First shared expense', 1000))

    const before = Date.now()
    const scheduled = await caller.delete({ groupId })
    expect(scheduled.scheduledDeletionAt.getTime()).toBeGreaterThanOrEqual(
      before + SEVEN_DAYS_MS,
    )
    expect(scheduled.scheduledDeletionAt.getTime()).toBeLessThanOrEqual(
      Date.now() + SEVEN_DAYS_MS,
    )
    const scheduledGroup = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
    })
    expect(scheduledGroup.deletionRequestedById).toBe(callerId)
    expect(scheduledGroup.scheduledDeletionAt).toEqual(
      scheduled.scheduledDeletionAt,
    )

    // The group remains readable while writes are frozen.
    const details = await caller.get({ groupId })
    expect(details.group.scheduledDeletionAt).toEqual(
      scheduled.scheduledDeletionAt,
    )
    await expect(
      caller.expenses.create(expenseInput('Blocked while frozen', 500)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(await prisma.expense.count({ where: { ledgerId } })).toBe(1)

    // Cancelling rolls the group back to writable and is idempotent.
    await expect(caller.cancelDeletion({ groupId })).resolves.toEqual({
      cancelled: true,
    })
    await expect(caller.cancelDeletion({ groupId })).resolves.toEqual({
      cancelled: true,
    })
    const cancelled = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
    })
    expect(cancelled.scheduledDeletionAt).toBeNull()
    expect(cancelled.deletionRequestedAt).toBeNull()
    expect(cancelled.deletionRequestedById).toBeNull()
    await expect(
      caller.expenses.create(expenseInput('After cancel', 500)),
    ).resolves.toMatchObject({ expenseId: expect.any(String) })

    // Reschedule, move the deadline into the past, verify cancel is refused,
    // then finalize the due test group.
    await caller.delete({ groupId })
    await prisma.group.update({
      where: { id: groupId },
      data: { scheduledDeletionAt: new Date(Date.now() - 1000) },
    })
    await expect(caller.cancelDeletion({ groupId })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    })
    expect(
      (await prisma.group.findUniqueOrThrow({ where: { id: groupId } }))
        .scheduledDeletionAt,
    ).not.toBeNull()

    await expect(finalizeDueGroupDeletion(groupId)).resolves.toEqual({
      finalized: true,
    })
    await expect(
      prisma.group.findUnique({ where: { id: groupId } }),
    ).resolves.toBeNull()
    await expect(
      prisma.ledger.findUnique({ where: { id: ledgerId } }),
    ).resolves.toBeNull()
    await expect(prisma.expense.count({ where: { ledgerId } })).resolves.toBe(0)

    // Deletion notices were planned before removal and survive the group row.
    const notices = await prisma.notificationDelivery.findMany({
      where: { recipientAccountId: callerId, category: 'GROUP_DELETION' },
      select: { snapshot: true },
    })
    const events = notices.map(
      (notice) => (notice.snapshot as { event?: string }).event,
    )
    expect(events).toEqual(
      expect.arrayContaining(['scheduled', 'cancelled', 'deleted']),
    )

    // The friend pair is free again, so a new ledger can be created.
    const recreated = await friendsRouter
      .createCaller(authFor(callerId, callerEmail, 'Caller'))
      .create({
        requestId: crypto.randomUUID(),
        friendFormValues: {
          peerAccountId: peerId,
          currency: '$',
          currencyCode: 'USD',
        },
      })
    expect(recreated.existed).toBe(false)
    expect(recreated.groupId).not.toBe(groupId)
    const recreatedGroup = await prisma.group.findUniqueOrThrow({
      where: { id: recreated.groupId },
    })
    trackedGroupIds.push(recreated.groupId)
    trackedLedgerIds.push(recreatedGroup.ledgerId)
  })

  it('last-member account erasure bypasses notices and deletes immediately', async () => {
    const soloId = `acct-gd-solo-${runId}`
    const soloEmail = `gd-solo-${runId}@test.example`
    createdAccountIds.push(soloId)
    await prisma.user.create({
      data: { id: soloId, email: soloEmail, emailVerified: true, name: 'Solo' },
    })
    const solo = groupsCaller(soloId, soloEmail, 'Solo')
    const { groupId } = await solo.create({
      requestId: crypto.randomUUID(),
      groupFormValues: {
        name: `Solo ${runId}`,
        currency: '$',
        currencyCode: 'USD',
        participants: [{ name: 'Solo' }],
      },
    })
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
      include: { ledger: true },
    })
    trackedGroupIds.push(groupId)
    trackedLedgerIds.push(group.ledgerId)

    await deleteGroup({
      groupId,
      actor: { accountId: soloId },
      onlyIfLastActiveMember: true,
    })

    await expect(
      prisma.group.findUnique({ where: { id: groupId } }),
    ).resolves.toBeNull()
    await expect(
      prisma.ledger.findUnique({ where: { id: group.ledgerId } }),
    ).resolves.toBeNull()
    await expect(
      prisma.notificationDelivery.count({
        where: { recipientAccountId: soloId, category: 'GROUP_DELETION' },
      }),
    ).resolves.toBe(0)
  })
})
