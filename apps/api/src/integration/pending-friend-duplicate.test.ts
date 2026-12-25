import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import {
  GroupInvitationStatus,
  GroupInvitationType,
  GroupMemberStatus,
  prisma,
} from '@spliit/db'

import {
  autoAcceptPendingFriendInvitationsForAccount,
  createFriendLedger,
} from '../lib/api/friends'
import { removeDuplicatePendingFriendGroup } from '../lib/api/shared-expenses/pending-acceptance'
import { InviteDuplicateFriendLedgerError } from '../lib/invitations/effects/errors'
import { acceptEmailInvitation } from '../lib/invitations/email-repository'
import { hashLinkToken } from '../lib/invitations/link-invitations'
import { acceptLinkInvitation } from '../lib/invitations/link-repository'
import { groupsRouter } from '../trpc/routers/groups'
import { sharedExpensesRouter } from '../trpc/routers/sharedExpenses'
import { checkDbConnection, testRunId } from './setup'

await checkDbConnection()

function pairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`
}

describe('Pending friend duplicate reconciliation — real DB', () => {
  const runId = testRunId()
  const createdAccountIds = new Set<string>()
  const emails = new Map<string, string>()
  const names = new Map<string, string>()
  const trackedGroupIds = new Set<string>()
  const trackedLedgerIds = new Set<string>()

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function createTestAccount(id: string, name: string) {
    const email = `${id}@test.example`
    createdAccountIds.add(id)
    emails.set(id, email)
    names.set(id, name)
    await prisma.user.create({
      data: { id, email, emailVerified: true, name },
    })
  }

  function authFor(accountId: string) {
    return {
      auth: {
        session: { id: `sess-${accountId}`, createdAt: new Date() },
        user: {
          id: accountId,
          email: emails.get(accountId)!,
          emailVerified: true,
          name: names.get(accountId)!,
          image: null,
        },
      },
    } as never
  }

  function sharedCaller(accountId: string) {
    return sharedExpensesRouter.createCaller(authFor(accountId))
  }

  function groupsCaller(accountId: string) {
    return groupsRouter.createCaller(authFor(accountId))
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

  async function createPendingFriendEmail(
    inviter: string,
    email: string,
    temporaryName?: string,
  ) {
    const result = await createFriendLedger({
      callerAccountId: inviter,
      peer: { email, temporaryName: temporaryName ?? null },
      currency: '$',
      currencyCode: 'USD',
    })
    expect(result.existed).toBe(false)
    const ledgerId = await trackGroup(result.groupId)
    return {
      groupId: result.groupId,
      invitationId: result.invitationId!,
      ledgerId,
    }
  }

  async function createPendingFriendLink(
    inviter: string,
    temporaryName?: string,
  ) {
    const result = await createFriendLedger({
      callerAccountId: inviter,
      peer: { link: true, temporaryName: temporaryName ?? null },
      currency: '$',
      currencyCode: 'USD',
    })
    expect(result.existed).toBe(false)
    const ledgerId = await trackGroup(result.groupId)
    return {
      groupId: result.groupId,
      invitationId: result.invitationId!,
      ledgerId,
      token: result.token!,
    }
  }

  async function addNativeExpense(args: {
    groupId: string
    inviterAccountId: string
    title: string
  }) {
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: args.groupId },
      select: {
        ledgerId: true,
        members: {
          where: { status: GroupMemberStatus.ACTIVE },
          select: {
            accountId: true,
            ledgerParticipant: { select: { id: true } },
          },
        },
        invitations: {
          where: {
            status: GroupInvitationStatus.PENDING,
            type: GroupInvitationType.EMAIL,
          },
          select: { ledgerParticipantId: true },
        },
      },
    })
    const payer = group.members.find(
      (member) => member.accountId === args.inviterAccountId,
    )?.ledgerParticipant?.id
    const pendingParticipant = group.invitations[0]?.ledgerParticipantId
    if (!payer || !pendingParticipant) {
      throw new Error('Pending friend group is missing ledger participants')
    }
    return prisma.expense.create({
      data: {
        id: `exp-pending-dup-${crypto.randomUUID()}`,
        ledgerId: group.ledgerId,
        createdByAccountId: args.inviterAccountId,
        title: args.title,
        amount: 2500,
        expenseDate: new Date('2026-12-20T10:00:00.000Z'),
        expenseTimeZone: 'UTC',
        paidByList: {
          create: [{ ledgerParticipantId: payer, shares: 2500 }],
        },
        paidFor: {
          create: [
            { ledgerParticipantId: payer, shares: 1 },
            { ledgerParticipantId: pendingParticipant, shares: 1 },
          ],
        },
      },
    })
  }

  async function startDraft(
    inviter: string,
    input: {
      friendAccountIds?: string[]
      friendGroupIds?: string[]
    },
  ) {
    const draft = await sharedCaller(inviter).startDraft({
      requestId: crypto.randomUUID(),
      ...input,
    })
    trackedLedgerIds.add(draft.ledgerId)
    return draft
  }

  afterAll(async () => {
    const accountIds = [...createdAccountIds]
    const discoveredGroups = await prisma.group
      .findMany({
        where: { members: { some: { accountId: { in: accountIds } } } },
        select: { id: true, ledgerId: true },
      })
      .catch(() => [])
    for (const group of discoveredGroups) {
      trackedGroupIds.add(group.id)
      trackedLedgerIds.add(group.ledgerId)
    }
    const discoveredShared = await prisma.sharedExpense
      .findMany({
        where: { createdByAccountId: { in: accountIds } },
        select: { ledgerId: true },
      })
      .catch(() => [])
    for (const shared of discoveredShared) {
      trackedLedgerIds.add(shared.ledgerId)
    }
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
      .deleteMany({ where: { id: { in: accountIds } } })
      .catch(() => {})
  })

  it('retains a nonempty duplicate pending ledger with its invitation and keeps shared drafts reachable', async () => {
    const inviter = `acct-dup-nonempty-i-${runId}`
    const peer = `acct-dup-nonempty-p-${runId}`
    await createTestAccount(inviter, 'Inviter')
    await createTestAccount(peer, 'Peer')
    const activeGroupId = await makeFriendLedger(inviter, peer)
    const stale = await createPendingFriendEmail(
      inviter,
      emails.get(peer)!,
      'Pending Peer',
    )
    const expense = await addNativeExpense({
      groupId: stale.groupId,
      inviterAccountId: inviter,
      title: 'Pre-accept native history',
    })
    const draft = await startDraft(inviter, {
      friendGroupIds: [stale.groupId],
    })
    const pendingParticipant = draft.participants.find(
      (participant) => participant.pending,
    )!

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await autoAcceptPendingFriendInvitationsForAccount({
      accountId: peer,
      accountEmail: emails.get(peer)!,
    })

    const staleGroup = await prisma.group.findUnique({
      where: { id: stale.groupId },
      include: { ledger: { include: { expenses: true } } },
    })
    expect(staleGroup).not.toBeNull()
    expect(staleGroup!.friendPairKey).toBeNull()
    expect(staleGroup!.ledger.expenses.map((row) => row.id)).toContain(
      expense.id,
    )
    const staleInvitation = await prisma.groupInvitation.findUnique({
      where: { id: stale.invitationId },
    })
    expect(staleInvitation?.status).toBe(GroupInvitationStatus.REVOKED)
    expect(staleInvitation?.revokedAt).not.toBeNull()
    const groupView = await groupsCaller(inviter).get({
      groupId: stale.groupId,
    })
    expect(groupView.group.id).toBe(stale.groupId)

    const draftRow = await prisma.sharedExpenseParticipant.findFirstOrThrow({
      where: {
        sharedExpenseId: draft.id,
        ledgerParticipantId: pendingParticipant.id,
      },
    })
    expect(draftRow).toMatchObject({
      accountId: peer,
      pendingFriendGroupId: null,
      removedAt: null,
    })
    const draftGet = await sharedCaller(peer).get({
      sharedExpenseId: draft.id,
    })
    expect(draftGet.sharedExpense.isDraft).toBe(true)
    expect(draftGet.sharedExpense.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: pendingParticipant.id,
          accountId: peer,
          pending: false,
          removed: false,
        }),
      ]),
    )

    const activeGroup = await prisma.group.findUnique({
      where: { id: activeGroupId },
      select: { friendPairKey: true },
    })
    expect(activeGroup?.friendPairKey).toBe(pairKey(inviter, peer))
  })

  it('removes only an empty duplicate pending group and its empty ledger', async () => {
    const inviter = `acct-dup-empty-i-${runId}`
    const peer = `acct-dup-empty-p-${runId}`
    await createTestAccount(inviter, 'Inviter')
    await createTestAccount(peer, 'Peer')
    const activeGroupId = await makeFriendLedger(inviter, peer)
    const stale = await createPendingFriendEmail(inviter, emails.get(peer)!)

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await autoAcceptPendingFriendInvitationsForAccount({
      accountId: peer,
      accountEmail: emails.get(peer)!,
    })

    expect(
      await prisma.group.findUnique({ where: { id: stale.groupId } }),
    ).toBeNull()
    expect(
      await prisma.groupInvitation.findUnique({
        where: { id: stale.invitationId },
      }),
    ).toBeNull()
    expect(
      await prisma.ledger.findUnique({ where: { id: stale.ledgerId } }),
    ).toBeNull()
    const activeGroup = await prisma.group.findUnique({
      where: { id: activeGroupId },
      select: { friendPairKey: true },
    })
    expect(activeGroup?.friendPairKey).toBe(pairKey(inviter, peer))
  })

  it('email acceptance sets the canonical friend pair key atomically', async () => {
    const inviter = `acct-email-pair-i-${runId}`
    const peer = `acct-email-pair-p-${runId}`
    await createTestAccount(inviter, 'Inviter')
    await createTestAccount(peer, 'Peer')
    const pending = await createPendingFriendEmail(
      inviter,
      emails.get(peer)!,
      'Email Peer',
    )

    const member = await acceptEmailInvitation(
      {
        invitationId: pending.invitationId,
        accountId: peer,
        accountEmail: emails.get(peer)!,
      },
      { now: () => new Date() },
    )
    expect(member.groupId).toBe(pending.groupId)
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: pending.groupId },
      select: { friendPairKey: true },
    })
    expect(group.friendPairKey).toBe(pairKey(inviter, peer))
    const invitation = await prisma.groupInvitation.findUniqueOrThrow({
      where: { id: pending.invitationId },
      select: { status: true, acceptedById: true },
    })
    expect(invitation).toEqual(
      expect.objectContaining({
        status: GroupInvitationStatus.ACCEPTED,
        acceptedById: peer,
      }),
    )
  })

  it('email duplicate acceptance retains a nonempty stale ledger and throws the duplicate error', async () => {
    const inviter = `acct-email-dup-i-${runId}`
    const peer = `acct-email-dup-p-${runId}`
    await createTestAccount(inviter, 'Inviter')
    await createTestAccount(peer, 'Peer')
    const activeGroupId = await makeFriendLedger(inviter, peer)
    const stale = await createPendingFriendEmail(inviter, emails.get(peer)!)
    const expense = await addNativeExpense({
      groupId: stale.groupId,
      inviterAccountId: inviter,
      title: 'Email duplicate history',
    })

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(
      acceptEmailInvitation(
        {
          invitationId: stale.invitationId,
          accountId: peer,
          accountEmail: emails.get(peer)!,
        },
        { now: () => new Date() },
      ),
    ).rejects.toBeInstanceOf(InviteDuplicateFriendLedgerError)

    const staleGroup = await prisma.group.findUnique({
      where: { id: stale.groupId },
      select: { id: true, friendPairKey: true },
    })
    expect(staleGroup).toEqual({ id: stale.groupId, friendPairKey: null })
    const invitation = await prisma.groupInvitation.findUnique({
      where: { id: stale.invitationId },
      select: { status: true },
    })
    expect(invitation?.status).toBe(GroupInvitationStatus.REVOKED)
    expect(
      await prisma.expense.findUnique({ where: { id: expense.id } }),
    ).not.toBeNull()
    const activeGroup = await prisma.group.findUnique({
      where: { id: activeGroupId },
      select: { friendPairKey: true },
    })
    expect(activeGroup?.friendPairKey).toBe(pairKey(inviter, peer))
  })

  it('link acceptance refuses a duplicate shared participant when the account is already in the expense', async () => {
    const inviter = `acct-link-dup-i-${runId}`
    const peer = `acct-link-dup-p-${runId}`
    await createTestAccount(inviter, 'Inviter')
    await createTestAccount(peer, 'Peer')
    await makeFriendLedger(inviter, peer)
    const pendingLink = await createPendingFriendLink(inviter, 'Link Peer')
    const draft = await startDraft(inviter, {
      friendAccountIds: [peer],
      friendGroupIds: [pendingLink.groupId],
    })
    const pendingParticipant = draft.participants.find(
      (participant) => participant.pending,
    )!

    await expect(
      acceptLinkInvitation(
        {
          accountId: peer,
          tokenHash: await hashLinkToken(pendingLink.token),
          expectedGroupId: pendingLink.groupId,
        },
        { now: () => new Date() },
      ),
    ).rejects.toThrow(/already a participant/)

    const invitation = await prisma.groupInvitation.findUniqueOrThrow({
      where: { id: pendingLink.invitationId },
      select: { status: true },
    })
    expect(invitation.status).toBe(GroupInvitationStatus.PENDING)
    const staleGroup = await prisma.group.findUniqueOrThrow({
      where: { id: pendingLink.groupId },
      select: { friendPairKey: true },
    })
    expect(staleGroup.friendPairKey).toBeNull()
    const pendingRow = await prisma.sharedExpenseParticipant.findFirstOrThrow({
      where: {
        sharedExpenseId: draft.id,
        ledgerParticipantId: pendingParticipant.id,
      },
    })
    expect(pendingRow).toMatchObject({
      accountId: null,
      pendingFriendGroupId: pendingLink.groupId,
      removedAt: null,
    })
    const rows = await prisma.sharedExpenseParticipant.findMany({
      where: { sharedExpenseId: draft.id, removedAt: null },
      select: { accountId: true },
    })
    expect(rows.filter((row) => row.accountId === peer)).toHaveLength(1)
  })

  it('email acceptance refuses a self invitation without setting a self pair key', async () => {
    const inviter = `acct-email-self-${runId}`
    await createTestAccount(inviter, 'Self Inviter')
    const pending = await createPendingFriendEmail(
      inviter,
      emails.get(inviter)!,
      'Self',
    )

    await expect(
      acceptEmailInvitation(
        {
          invitationId: pending.invitationId,
          accountId: inviter,
          accountEmail: emails.get(inviter)!,
        },
        { now: () => new Date() },
      ),
    ).rejects.toThrow(/yourself/)

    const group = await prisma.group.findUniqueOrThrow({
      where: { id: pending.groupId },
      select: {
        friendPairKey: true,
        _count: { select: { members: true } },
      },
    })
    expect(group.friendPairKey).toBeNull()
    expect(group._count.members).toBe(1)
    const invitation = await prisma.groupInvitation.findUniqueOrThrow({
      where: { id: pending.invitationId },
      select: { status: true },
    })
    expect(invitation.status).toBe(GroupInvitationStatus.PENDING)
  })

  it('duplicate cleanup failure preserves the stale group, ledger, invitation, and pending shared participant', async () => {
    const inviter = `acct-dup-fail-i-${runId}`
    const peer = `acct-dup-fail-p-${runId}`
    await createTestAccount(inviter, 'Inviter')
    await createTestAccount(peer, 'Peer')
    await makeFriendLedger(inviter, peer)
    const stale = await createPendingFriendEmail(inviter, emails.get(peer)!)
    const draft = await startDraft(inviter, {
      friendAccountIds: [peer],
      friendGroupIds: [stale.groupId],
    })
    const pendingParticipant = draft.participants.find(
      (participant) => participant.pending,
    )!

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(
      removeDuplicatePendingFriendGroup({
        invitationId: stale.invitationId,
        groupId: stale.groupId,
        pairKey: pairKey(inviter, peer),
        acceptedAccountId: peer,
        kind: 'email',
      }),
    ).resolves.toEqual({ status: 'failed' })

    const staleGroup = await prisma.group.findUnique({
      where: { id: stale.groupId },
      select: { id: true, friendPairKey: true },
    })
    expect(staleGroup).toEqual({ id: stale.groupId, friendPairKey: null })
    expect(
      await prisma.ledger.findUnique({ where: { id: stale.ledgerId } }),
    ).not.toBeNull()
    const invitation = await prisma.groupInvitation.findUniqueOrThrow({
      where: { id: stale.invitationId },
      select: { status: true },
    })
    expect(invitation.status).toBe(GroupInvitationStatus.PENDING)
    const pendingRow = await prisma.sharedExpenseParticipant.findFirstOrThrow({
      where: {
        sharedExpenseId: draft.id,
        ledgerParticipantId: pendingParticipant.id,
      },
    })
    expect(pendingRow).toMatchObject({
      accountId: null,
      pendingFriendGroupId: stale.groupId,
      removedAt: null,
    })
    const rows = await prisma.sharedExpenseParticipant.findMany({
      where: { sharedExpenseId: draft.id, removedAt: null },
      select: { accountId: true },
    })
    expect(rows.filter((row) => row.accountId === peer)).toHaveLength(1)
  })
})
