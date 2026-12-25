import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { GroupInvitationStatus, GroupMemberStatus, prisma } from '@spliit/db'

import { getGroupBalances } from '../lib/api/balances'
import { createFriendLedger } from '../lib/api/friends'
import { reconcileSharedExpensePendingAcceptance } from '../lib/api/shared-expenses/access'
import { getFriendLedgerSharedBalanceExpenses } from '../lib/api/shared-expenses/balances'
import {
  createEmailInvitation,
  revokeInvitation,
} from '../lib/invitations/email-invitations'
import { groupsRouter } from '../trpc/routers/groups'
import { invitationsRouter } from '../trpc/routers/invitations'
import { sharedExpensesRouter } from '../trpc/routers/sharedExpenses'
import { checkDbConnection, testRunId } from './setup'

await checkDbConnection()

describe('Pending friend invitation shared-expense lifecycle — real DB', () => {
  const runId = testRunId()
  const accountIds = {
    inviter: `acct-spl-i-${runId}`,
    active: `acct-spl-a-${runId}`,
    peer: `acct-spl-p-${runId}`,
    inviter2: `acct-spl-i2-${runId}`,
    active2: `acct-spl-a2-${runId}`,
  }
  const emails: Record<string, string> = {}
  const names: Record<string, string> = {
    [accountIds.inviter]: 'Lifecycle Inviter',
    [accountIds.active]: 'Lifecycle Active',
    [accountIds.peer]: 'Lifecycle Peer',
    [accountIds.inviter2]: 'Revoke Inviter',
    [accountIds.active2]: 'Revoke Active',
  }
  const createdAccountIds = new Set(Object.values(accountIds))
  const trackedGroupIds = new Set<string>()
  const trackedLedgerIds = new Set<string>()

  function makeAuth(accountId: string) {
    return {
      auth: {
        session: { id: `sess-${accountId}`, createdAt: new Date() },
        user: {
          id: accountId,
          email: emails[accountId]!,
          emailVerified: true,
          name: names[accountId]!,
          image: null,
        },
      },
    } as never
  }

  function sharedCaller(accountId: string) {
    return sharedExpensesRouter.createCaller(makeAuth(accountId))
  }

  function groupsCaller(accountId: string) {
    return groupsRouter.createCaller(makeAuth(accountId))
  }

  function invitationsCaller(accountId: string) {
    return invitationsRouter.createCaller(makeAuth(accountId))
  }

  async function trackGroup(groupId: string) {
    trackedGroupIds.add(groupId)
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
      select: { ledgerId: true },
    })
    trackedLedgerIds.add(group.ledgerId)
    return group.ledgerId
  }

  async function makeFriendLedger(a: string, b: string) {
    const result = await createFriendLedger({
      callerAccountId: a,
      peer: { accountId: b },
      currency: '$',
      currencyCode: 'USD',
    })
    expect(result.existed).toBe(false)
    await trackGroup(result.groupId)
    return result.groupId
  }

  async function startDraft(
    accountId: string,
    input: { friendAccountIds?: string[]; friendGroupIds?: string[] },
  ) {
    const draft = await sharedCaller(accountId).startDraft({
      requestId: crypto.randomUUID(),
      ...input,
    })
    trackedLedgerIds.add(draft.ledgerId)
    return draft
  }

  function canonicalExpense(args: {
    title: string
    amount: number
    payer: string
    paidFor: string[]
  }) {
    return {
      title: args.title,
      amount: args.amount,
      paidByList: [{ participant: args.payer, shares: args.amount }],
      paidBySplitMode: 'BY_AMOUNT' as const,
      isMultiPayer: false,
      paidFor: args.paidFor.map((participant) => ({
        participant,
        shares: 1,
      })),
      category: 'general' as const,
      splitMode: 'EVENLY' as const,
      expenseDate: new Date('2026-12-20T10:00:00.000Z').toISOString(),
      expenseTimeZone: 'UTC',
      documents: [],
      recurrenceRule: 'NONE' as const,
    }
  }

  async function groupLedgerParticipantIds(args: {
    groupId: string
    invitationId?: string
  }) {
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: args.groupId },
      select: {
        members: {
          where: { status: GroupMemberStatus.ACTIVE },
          select: {
            accountId: true,
            ledgerParticipant: { select: { id: true } },
          },
        },
        invitations: {
          where: args.invitationId
            ? { id: args.invitationId }
            : { status: GroupInvitationStatus.PENDING },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { ledgerParticipantId: true },
        },
      },
    })
    return {
      memberParticipantByAccount: new Map(
        group.members.flatMap((member) =>
          member.ledgerParticipant
            ? [[member.accountId, member.ledgerParticipant.id] as const]
            : [],
        ),
      ),
      pendingLedgerParticipantId:
        group.invitations.find((invitation) => invitation.ledgerParticipantId)
          ?.ledgerParticipantId ?? null,
    }
  }

  beforeAll(async () => {
    for (const accountId of createdAccountIds) {
      emails[accountId] = `${accountId}@test.example`
      await prisma.user.create({
        data: {
          id: accountId,
          email: emails[accountId]!,
          emailVerified: true,
          name: names[accountId]!,
        },
      })
    }
  })

  afterAll(async () => {
    const discoveredGroups = await prisma.group
      .findMany({
        where: {
          members: { some: { accountId: { in: [...createdAccountIds] } } },
        },
        select: { id: true, ledgerId: true },
      })
      .catch(() => [])
    for (const group of discoveredGroups) {
      trackedGroupIds.add(group.id)
      trackedLedgerIds.add(group.ledgerId)
    }
    const discoveredShared = await prisma.sharedExpense
      .findMany({
        where: { createdByAccountId: { in: [...createdAccountIds] } },
        select: { ledgerId: true },
      })
      .catch(() => [])
    for (const row of discoveredShared) trackedLedgerIds.add(row.ledgerId)
    for (const ledgerId of trackedLedgerIds) {
      await prisma.sharedExpense
        .deleteMany({ where: { ledgerId } })
        .catch(() => {})
      await prisma.expenseDocument
        .deleteMany({ where: { ledgerId } })
        .catch(() => {})
      await prisma.expense.deleteMany({ where: { ledgerId } }).catch(() => {})
      await prisma.ledger.delete({ where: { id: ledgerId } }).catch(() => {})
    }
    for (const groupId of trackedGroupIds) {
      await prisma.group.delete({ where: { id: groupId } }).catch(() => {})
    }
    await prisma.user
      .deleteMany({ where: { id: { in: [...createdAccountIds] } } })
      .catch(() => {})
  })

  it('declining a pending email friend releases its shared participant and pending debt without affecting accepted participants', async () => {
    const inviter = accountIds.inviter
    const active = accountIds.active
    const peer = accountIds.peer
    const activeGroupId = await makeFriendLedger(inviter, active)
    const pending = await createFriendLedger({
      callerAccountId: inviter,
      peer: { email: emails[peer]!, temporaryName: 'Pending Peer' },
      currency: '$',
      currencyCode: 'USD',
    })
    expect(pending.existed).toBe(false)
    if (pending.existed) throw new Error('expected a pending friend ledger')
    const pendingGroupId = pending.groupId
    const invitationId = pending.invitationId!
    await trackGroup(pendingGroupId)

    const draft = await startDraft(inviter, {
      friendGroupIds: [activeGroupId, pendingGroupId],
    })
    const inviterParticipant = draft.participants.find(
      (participant) => participant.accountId === inviter,
    )!
    const activeParticipant = draft.participants.find(
      (participant) => participant.accountId === active,
    )!
    const pendingParticipant = draft.participants.find(
      (participant) => participant.pending,
    )!
    await expect(
      sharedCaller(inviter).create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpense({
          title: 'Pending friend lunch',
          amount: 1200,
          payer: inviterParticipant.id,
          paidFor: [
            inviterParticipant.id,
            activeParticipant.id,
            pendingParticipant.id,
          ],
        }) as never,
      }),
    ).resolves.toEqual({ expenseId: draft.id, version: 1 })

    const pendingGroupIds = await groupLedgerParticipantIds({
      groupId: pendingGroupId,
      invitationId,
    })
    const inviterPendingGroupLp =
      pendingGroupIds.memberParticipantByAccount.get(inviter)!
    const pendingGroupLp = pendingGroupIds.pendingLedgerParticipantId!
    const activeGroupIds = await groupLedgerParticipantIds({
      groupId: activeGroupId,
    })
    const inviterActiveGroupLp =
      activeGroupIds.memberParticipantByAccount.get(inviter)!
    const activeGroupLp = activeGroupIds.memberParticipantByAccount.get(active)!

    expect(await getGroupBalances(pendingGroupId)).toMatchObject({
      [pendingGroupLp]: { total: -400 },
      [inviterPendingGroupLp]: { total: 400 },
    })
    const snapshotBefore = await groupsCaller(inviter).offlineSnapshot({
      groupId: pendingGroupId,
    })
    expect(snapshotBefore.balances.balances[pendingGroupLp]?.total).toBe(-400)
    const revisionBefore = (
      await prisma.group.findUniqueOrThrow({
        where: { id: pendingGroupId },
        select: { offlineContentRevision: true },
      })
    ).offlineContentRevision

    await invitationsCaller(peer).decline({ invitationId })

    const declined = await prisma.groupInvitation.findUniqueOrThrow({
      where: { id: invitationId },
      select: { status: true },
    })
    expect(declined.status).toBe(GroupInvitationStatus.DECLINED)
    const releasedRow = await prisma.sharedExpenseParticipant.findUniqueOrThrow(
      {
        where: { ledgerParticipantId: pendingParticipant.id },
        select: {
          accountId: true,
          pendingFriendGroupId: true,
          removedAt: true,
        },
      },
    )
    expect(releasedRow).toMatchObject({
      accountId: null,
      pendingFriendGroupId: null,
    })
    expect(releasedRow.removedAt).not.toBeNull()
    const releasedLedgerParticipant =
      await prisma.ledgerParticipant.findUniqueOrThrow({
        where: { id: pendingParticipant.id },
        select: { removedAt: true },
      })
    expect(releasedLedgerParticipant.removedAt).not.toBeNull()

    expect(await getGroupBalances(pendingGroupId)).toEqual({})
    expect(await getFriendLedgerSharedBalanceExpenses(pendingGroupId)).toEqual(
      [],
    )
    const snapshotAfter = await groupsCaller(inviter).offlineSnapshot({
      groupId: pendingGroupId,
    })
    expect(snapshotAfter.balances.balances[pendingGroupLp]).toBeUndefined()
    expect(
      snapshotAfter.balances.balances[inviterPendingGroupLp],
    ).toBeUndefined()
    const revisionAfter = (
      await prisma.group.findUniqueOrThrow({
        where: { id: pendingGroupId },
        select: { offlineContentRevision: true },
      })
    ).offlineContentRevision
    expect(revisionAfter > revisionBefore).toBe(true)

    // Re-inviting the same email on the retained pending friend group must not
    // resurrect the declined invitation's stale shared-expense debt.
    const reinvited = await createEmailInvitation({
      groupId: pendingGroupId,
      email: emails[peer]!,
      role: 'MEMBER',
      inviterAccountId: inviter,
      temporaryName: 'Pending Peer Again',
    })
    expect(reinvited.status).toBe(GroupInvitationStatus.PENDING)
    expect(await getGroupBalances(pendingGroupId)).toEqual({})
    const snapshotAfterReinvite = await groupsCaller(inviter).offlineSnapshot({
      groupId: pendingGroupId,
    })
    expect(
      snapshotAfterReinvite.balances.balances[pendingGroupLp],
    ).toBeUndefined()
    const reconciled = await prisma.$transaction((tx) =>
      reconcileSharedExpensePendingAcceptance({
        tx,
        pendingFriendGroupId: pendingGroupId,
        acceptedAccountId: peer,
      }),
    )
    expect(reconciled.relinkedParticipants).toBe(0)
    const stillReleased =
      await prisma.sharedExpenseParticipant.findUniqueOrThrow({
        where: { ledgerParticipantId: pendingParticipant.id },
        select: {
          accountId: true,
          pendingFriendGroupId: true,
          removedAt: true,
        },
      })
    expect(stillReleased).toMatchObject({
      accountId: null,
      pendingFriendGroupId: null,
    })
    expect(stillReleased.removedAt).not.toBeNull()

    // The other accepted participant's shared access and balances remain live.
    const activeRow = await prisma.sharedExpenseParticipant.findUniqueOrThrow({
      where: { ledgerParticipantId: activeParticipant.id },
      select: { accountId: true, pendingFriendGroupId: true, removedAt: true },
    })
    expect(activeRow).toEqual({
      accountId: active,
      pendingFriendGroupId: null,
      removedAt: null,
    })
    const activeDetail = await sharedCaller(active).get({
      sharedExpenseId: draft.id,
    })
    expect(activeDetail.sharedExpense.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: activeParticipant.id,
          accountId: active,
          name: names[active],
          pending: false,
          removed: false,
        }),
        expect.objectContaining({
          id: inviterParticipant.id,
          accountId: inviter,
          pending: false,
          removed: false,
        }),
        expect.objectContaining({
          id: pendingParticipant.id,
          accountId: null,
          pending: false,
          removed: true,
          pendingFriendGroupId: null,
        }),
      ]),
    )
    expect(await getGroupBalances(activeGroupId)).toMatchObject({
      [activeGroupLp]: { total: -400 },
      [inviterActiveGroupLp]: { total: 400 },
    })
    const activeList = await sharedCaller(active).listForFriend({
      friendAccountId: inviter,
    })
    const listed = activeList.sharedExpenses.find((row) => row.id === draft.id)
    expect(listed).toMatchObject({ id: draft.id, yourShare: 400 })
    expect(
      listed!.participants.find(
        (participant) => participant.id === pendingParticipant.id,
      ),
    ).toMatchObject({
      pending: false,
      removed: true,
      pendingFriendGroupId: null,
    })
  })

  it('revoking a pending friend link releases shared obligations and bumps the pending group offline revision', async () => {
    const inviter = accountIds.inviter2
    const active = accountIds.active2
    const activeGroupId = await makeFriendLedger(inviter, active)
    const pending = await createFriendLedger({
      callerAccountId: inviter,
      peer: { link: true, temporaryName: 'Pending Revoke' },
      currency: '$',
      currencyCode: 'USD',
    })
    expect(pending.existed).toBe(false)
    if (pending.existed) throw new Error('expected a pending friend ledger')
    const pendingGroupId = pending.groupId
    const invitationId = pending.invitationId!
    await trackGroup(pendingGroupId)

    const draft = await startDraft(inviter, {
      friendGroupIds: [activeGroupId, pendingGroupId],
    })
    const inviterParticipant = draft.participants.find(
      (participant) => participant.accountId === inviter,
    )!
    const activeParticipant = draft.participants.find(
      (participant) => participant.accountId === active,
    )!
    const pendingParticipant = draft.participants.find(
      (participant) => participant.pending,
    )!
    await expect(
      sharedCaller(inviter).create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpense({
          title: 'Pending link dinner',
          amount: 1200,
          payer: inviterParticipant.id,
          paidFor: [
            inviterParticipant.id,
            activeParticipant.id,
            pendingParticipant.id,
          ],
        }) as never,
      }),
    ).resolves.toEqual({ expenseId: draft.id, version: 1 })

    const pendingGroupIds = await groupLedgerParticipantIds({
      groupId: pendingGroupId,
      invitationId,
    })
    const inviterPendingGroupLp =
      pendingGroupIds.memberParticipantByAccount.get(inviter)!
    const pendingGroupLp = pendingGroupIds.pendingLedgerParticipantId!
    const activeGroupIds = await groupLedgerParticipantIds({
      groupId: activeGroupId,
    })
    const inviterActiveGroupLp =
      activeGroupIds.memberParticipantByAccount.get(inviter)!
    const activeGroupLp = activeGroupIds.memberParticipantByAccount.get(active)!

    expect(await getGroupBalances(pendingGroupId)).toMatchObject({
      [pendingGroupLp]: { total: -400 },
      [inviterPendingGroupLp]: { total: 400 },
    })
    const snapshotBefore = await groupsCaller(inviter).offlineSnapshot({
      groupId: pendingGroupId,
    })
    expect(snapshotBefore.balances.balances[pendingGroupLp]?.total).toBe(-400)
    const revisionBefore = (
      await prisma.group.findUniqueOrThrow({
        where: { id: pendingGroupId },
        select: { offlineContentRevision: true },
      })
    ).offlineContentRevision

    const revoked = await revokeInvitation({
      invitationId,
      groupId: pendingGroupId,
      actor: { accountId: inviter },
    })
    expect(revoked).not.toBeNull()
    expect(revoked!.status).toBe(GroupInvitationStatus.REVOKED)
    expect(revoked!.revokedAt).not.toBeNull()
    expect(revoked!.linkToken).toBeNull()

    const releasedRow = await prisma.sharedExpenseParticipant.findUniqueOrThrow(
      {
        where: { ledgerParticipantId: pendingParticipant.id },
        select: {
          accountId: true,
          pendingFriendGroupId: true,
          removedAt: true,
        },
      },
    )
    expect(releasedRow).toMatchObject({
      accountId: null,
      pendingFriendGroupId: null,
    })
    expect(releasedRow.removedAt).not.toBeNull()
    const releasedLedgerParticipant =
      await prisma.ledgerParticipant.findUniqueOrThrow({
        where: { id: pendingParticipant.id },
        select: { removedAt: true },
      })
    expect(releasedLedgerParticipant.removedAt).not.toBeNull()

    expect(await getGroupBalances(pendingGroupId)).toEqual({})
    expect(await getFriendLedgerSharedBalanceExpenses(pendingGroupId)).toEqual(
      [],
    )
    const snapshotAfter = await groupsCaller(inviter).offlineSnapshot({
      groupId: pendingGroupId,
    })
    expect(snapshotAfter.balances.balances[pendingGroupLp]).toBeUndefined()
    expect(
      snapshotAfter.balances.balances[inviterPendingGroupLp],
    ).toBeUndefined()
    const revisionAfter = (
      await prisma.group.findUniqueOrThrow({
        where: { id: pendingGroupId },
        select: { offlineContentRevision: true },
      })
    ).offlineContentRevision
    expect(revisionAfter > revisionBefore).toBe(true)

    const inviterFriends = await sharedCaller(inviter).friends()
    expect(
      inviterFriends.friends.some(
        (friend) => friend.friendGroupId === pendingGroupId,
      ),
    ).toBe(false)
    await expect(
      sharedCaller(inviter).startDraft({
        requestId: crypto.randomUUID(),
        friendGroupIds: [pendingGroupId],
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })

    const activeRow = await prisma.sharedExpenseParticipant.findUniqueOrThrow({
      where: { ledgerParticipantId: activeParticipant.id },
      select: { accountId: true, pendingFriendGroupId: true, removedAt: true },
    })
    expect(activeRow).toEqual({
      accountId: active,
      pendingFriendGroupId: null,
      removedAt: null,
    })
    expect(await getGroupBalances(activeGroupId)).toMatchObject({
      [activeGroupLp]: { total: -400 },
      [inviterActiveGroupLp]: { total: 400 },
    })
  })
})
