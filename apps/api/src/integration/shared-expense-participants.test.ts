import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { prisma } from '@spliit/db'

import { createFriendLedger } from '../lib/api/friends'
import { parseSharedExpenseFxSnapshots } from '../lib/api/shared-expenses/fx'
import {
  confirmSharedExpenseParticipantChange,
  prepareSharedExpenseParticipantChange,
} from '../lib/api/shared-expenses/participant-management'
import type { FiatFetchImpl } from '../lib/fiat-rates'
import { sharedExpensesRouter } from '../trpc/routers/sharedExpenses'
import { sharedExpenseParticipantsRouter } from '../trpc/routers/sharedExpenses/participants'
import { checkDbConnection, testRunId } from './setup'

await checkDbConnection()

function pairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`
}

describe('Shared expense participant management — real DB', () => {
  const runId = testRunId()
  const accountIds = {
    a: `acct-sep-a-${runId}`,
    b: `acct-sep-b-${runId}`,
    c: `acct-sep-c-${runId}`,
    d: `acct-sep-d-${runId}`,
    e: `acct-sep-e-${runId}`,
  }
  const names: Record<string, string> = {
    [accountIds.a]: 'Alice Participants',
    [accountIds.b]: 'Bob Participants',
    [accountIds.c]: 'Cara Participants',
    [accountIds.d]: 'Dan Participants',
    [accountIds.e]: 'Eve Participants',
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
          email: `${accountId}@test.example`,
          emailVerified: true,
          name: names[accountId] ?? accountId,
          image: null,
        },
      },
    } as never
  }

  function sharedCaller(accountId: string) {
    return sharedExpensesRouter.createCaller(makeAuth(accountId))
  }

  function participantsCaller(accountId: string) {
    return sharedExpenseParticipantsRouter.createCaller(makeAuth(accountId))
  }

  async function createAccount(accountId: string, name: string) {
    createdAccountIds.add(accountId)
    names[accountId] = name
    await prisma.user.create({
      data: {
        id: accountId,
        email: `${accountId}@test.example`,
        emailVerified: true,
        name,
      },
    })
  }

  async function makeFriendLedger(a: string, b: string, currencyCode = 'USD') {
    const result = await createFriendLedger({
      callerAccountId: a,
      peer: { accountId: b },
      currency: currencyCode === 'USD' ? '$' : '€',
      currencyCode,
    })
    await trackGroup(result.groupId)
    return result.groupId
  }

  function trackGroup(groupId: string) {
    trackedGroupIds.add(groupId)
    return prisma.group
      .findUniqueOrThrow({
        where: { id: groupId },
        select: { ledgerId: true },
      })
      .then((group) => trackedLedgerIds.add(group.ledgerId))
  }

  async function startDraft(a: string, friends: string[]) {
    const draft = await sharedCaller(a).startDraft({
      requestId: crypto.randomUUID(),
      friendAccountIds: friends,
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

  async function participantIds(draftId: string) {
    const shared = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draftId },
      include: {
        participants: {
          select: { accountId: true, ledgerParticipantId: true, id: true },
        },
      },
    })
    const byAccount = new Map(
      shared.participants
        .filter((participant) => participant.accountId != null)
        .map((participant) => [
          participant.accountId!,
          participant.ledgerParticipantId,
        ]),
    )
    return { byAccount, participants: shared.participants }
  }

  async function groupRevision(a: string, b: string) {
    const group = await prisma.group.findFirst({
      where: { groupType: 'FRIEND', friendPairKey: pairKey(a, b) },
      select: { id: true, offlineContentRevision: true },
    })
    if (group) trackedGroupIds.add(group.id)
    return group
  }

  beforeAll(async () => {
    for (const id of Object.values(accountIds)) {
      await createAccount(id, names[id]!)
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

  it('manages draft participants with restore identity and stale-preview conflict guarding', async () => {
    const { a, b, c, d } = accountIds
    await makeFriendLedger(a, b)
    await makeFriendLedger(a, c)
    await makeFriendLedger(a, d)
    const draft = await startDraft(a, [b, c])
    const { byAccount, participants } = await participantIds(draft.id)
    const lpA = byAccount.get(a)!
    const lpB = byAccount.get(b)!
    const lpC = byAccount.get(c)!

    // Creator-only: active non-creators get FORBIDDEN, outsiders NOT_FOUND.
    await expect(
      participantsCaller(b).get({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      participantsCaller(d).get({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      participantsCaller(b).prepare({
        sharedExpenseId: draft.id,
        expectedVersion: null,
        addFriendGroupIds: [],
        removeParticipantIds: [lpC],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })

    const state = await participantsCaller(a).get({ sharedExpenseId: draft.id })
    expect(state).toMatchObject({
      sharedExpenseId: draft.id,
      isDraft: true,
      version: null,
    })
    expect(state.participants).toHaveLength(3)
    expect(
      state.availableFriends.find((friend) => friend.accountId === b),
    ).toMatchObject({ alreadyParticipant: true, pending: false })
    expect(
      state.availableFriends.find((friend) => friend.accountId === d),
    ).toMatchObject({ alreadyParticipant: false, pending: false })

    // Removing the creator is a preview blocker, not a silent mutation.
    const removeCreator = await participantsCaller(a).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: null,
      addFriendGroupIds: [],
      removeParticipantIds: [lpA],
    })
    expect(removeCreator.confirmationToken).toBeNull()
    expect(removeCreator.preview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'cannotRemoveCreator' }),
      ]),
    )

    // Remove B from the draft, then remove B's access in the database.
    const removeB = await participantsCaller(a).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: null,
      addFriendGroupIds: [],
      removeParticipantIds: [lpB],
    })
    expect(removeB.preview.canSave).toBe(true)
    expect(removeB.preview.allocations).toBeNull()
    expect(removeB.preview.obligations.after).toBeNull()
    await participantsCaller(a).confirm({
      confirmationToken: removeB.confirmationToken!,
    })
    const removedRow = await prisma.sharedExpenseParticipant.findFirstOrThrow({
      where: {
        sharedExpenseId: draft.id,
        ledgerParticipantId: lpB,
      },
      include: { ledgerParticipant: true },
    })
    expect(removedRow.removedAt).not.toBeNull()
    expect(removedRow.ledgerParticipant.removedAt).not.toBeNull()
    await expect(
      sharedCaller(b).get({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // Re-adding B revives the same per-ledger participant id.
    const readdB = await participantsCaller(a).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: null,
      addFriendGroupIds: [
        (
          await prisma.group.findFirstOrThrow({
            where: { groupType: 'FRIEND', friendPairKey: pairKey(a, b) },
            select: { id: true },
          })
        ).id,
      ],
      removeParticipantIds: [],
    })
    expect(readdB.confirmationToken).not.toBeNull()
    const restored = readdB.preview.participants.find(
      (participant) => participant.id === lpB,
    )
    expect(restored).toMatchObject({
      change: 'restore',
      pending: false,
    })
    await participantsCaller(a).confirm({
      confirmationToken: readdB.confirmationToken!,
    })
    const activeRows = await prisma.sharedExpenseParticipant.findMany({
      where: { sharedExpenseId: draft.id, ledgerParticipantId: lpB },
    })
    expect(activeRows).toHaveLength(1)
    expect(activeRows[0]!.removedAt).toBeNull()
    expect(activeRows[0]!.id).toBe(
      participants.find(
        (participant) => participant.ledgerParticipantId === lpB,
      )!.id,
    )
    await expect(
      sharedCaller(b).get({ sharedExpenseId: draft.id }),
    ).resolves.toBeDefined()

    // A stale preview token is rejected after another confirmed change.
    const addD1 = await participantsCaller(a).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: null,
      addFriendGroupIds: [
        (
          await prisma.group.findFirstOrThrow({
            where: { groupType: 'FRIEND', friendPairKey: pairKey(a, d) },
            select: { id: true },
          })
        ).id,
      ],
      removeParticipantIds: [],
    })
    const addD2 = await participantsCaller(a).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: null,
      addFriendGroupIds: [
        (
          await prisma.group.findFirstOrThrow({
            where: { groupType: 'FRIEND', friendPairKey: pairKey(a, d) },
            select: { id: true },
          })
        ).id,
      ],
      removeParticipantIds: [],
    })
    await participantsCaller(a).confirm({
      confirmationToken: addD1.confirmationToken!,
    })
    await expect(
      participantsCaller(a).confirm({
        confirmationToken: addD2.confirmationToken!,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(
      prisma.activity.count({ where: { ledgerId: draft.ledgerId } }),
    ).resolves.toBe(0)
  })

  it('reallocates paid amounts and shares atomically on an accepted expense with version guard', async () => {
    const { a, b, c, d, e } = accountIds
    await makeFriendLedger(a, b)
    await makeFriendLedger(a, c)
    await makeFriendLedger(a, d)
    await makeFriendLedger(a, e)
    const draft = await startDraft(a, [b, c])
    const { byAccount } = await participantIds(draft.id)
    const lpA = byAccount.get(a)!
    const lpB = byAccount.get(b)!
    const lpC = byAccount.get(c)!

    await sharedCaller(a).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: canonicalExpense({
        title: 'Accepted participants dinner',
        amount: 3000,
        payer: lpB,
        paidFor: [lpB, lpC],
      }),
    })

    const beforeRevisions = {
      ab: (await groupRevision(a, b))?.offlineContentRevision ?? 0n,
      ac: (await groupRevision(a, c))?.offlineContentRevision ?? 0n,
      bc: (await groupRevision(b, c))?.offlineContentRevision ?? 0n,
    }

    // Active non-creator cannot manage or read the manager state.
    await expect(
      participantsCaller(b).get({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      participantsCaller(e).get({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // Removing a payer / assigned participant is blocked without redistribution.
    const blocked = await participantsCaller(a).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: 1,
      addFriendGroupIds: [],
      removeParticipantIds: [lpB],
    })
    expect(blocked.confirmationToken).toBeNull()
    expect(blocked.preview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'paidByReallocationRequired',
          participantId: lpB,
        }),
        expect.objectContaining({
          code: 'paidForReallocationRequired',
          participantId: lpB,
        }),
      ]),
    )

    const prepared = await participantsCaller(a).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: 1,
      addFriendGroupIds: [],
      removeParticipantIds: [lpB],
      reallocation: {
        paidBy: [
          {
            fromParticipantId: lpB,
            to: [
              { kind: 'participant', id: lpA },
              { kind: 'participant', id: lpC },
            ],
          },
        ],
        paidFor: [
          {
            fromParticipantId: lpB,
            to: [{ kind: 'participant', id: lpC }],
          },
        ],
        includeAddedInPaidFor: false,
      },
    })
    expect(prepared.preview.blockers).toEqual([])
    expect(prepared.preview.canSave).toBe(true)
    const entryA = prepared.preview.participants.find((p) => p.id === lpA)!
    const entryB = prepared.preview.participants.find((p) => p.id === lpB)!
    const entryC = prepared.preview.participants.find((p) => p.id === lpC)!
    expect(entryB).toMatchObject({
      change: 'remove',
      after: null,
      before: { paidMinor: 3000, owedMinor: 1500, netMinor: 1500 },
    })
    expect(entryA.after).toEqual({
      paidMinor: 1500,
      owedMinor: 0,
      netMinor: 1500,
    })
    expect(entryC.after).toEqual({
      paidMinor: 1500,
      owedMinor: 3000,
      netMinor: -1500,
    })
    expect(prepared.preview.allocations?.paidBy).toEqual([
      { participantId: lpA, shares: 1500 },
      { participantId: lpC, shares: 1500 },
    ])

    const confirmed = await participantsCaller(a).confirm({
      confirmationToken: prepared.confirmationToken!,
    })
    expect(confirmed).toEqual({
      sharedExpenseId: draft.id,
      expenseId: draft.id,
      version: 2,
    })

    const participantUpdateActivity = await prisma.activity.findFirstOrThrow({
      where: {
        ledgerId: draft.ledgerId,
        type: 'EXPENSE_UPDATED',
        subjectType: 'EXPENSE',
        subjectId: draft.id,
      },
      orderBy: { time: 'desc' },
    })
    expect(participantUpdateActivity.data).toMatchObject({
      kind: 'expense',
      title: 'Accepted participants dinner',
      changedFields: ['payers', 'split'],
    })
    const participantUpdateDeliveries =
      await prisma.notificationDelivery.findMany({
        where: { activityId: participantUpdateActivity.id },
        select: { recipientAccountId: true },
      })
    const notifiedAccounts = new Set(
      participantUpdateDeliveries.map(
        (delivery) => delivery.recipientAccountId,
      ),
    )
    expect(notifiedAccounts.has(c)).toBe(true)
    expect(notifiedAccounts.has(b)).toBe(false)
    expect(notifiedAccounts.has(a)).toBe(false)

    const expense = await prisma.expense.findUniqueOrThrow({
      where: { id: draft.id },
      include: {
        paidByList: { orderBy: { ledgerParticipantId: 'asc' } },
        paidFor: true,
      },
    })
    expect(expense.version).toBe(2)
    expect(expense.amount).toBe(3000)
    expect(expense.paidByList).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ledgerParticipantId: lpA, shares: 1500 }),
        expect.objectContaining({ ledgerParticipantId: lpC, shares: 1500 }),
      ]),
    )
    expect(expense.paidByList).toHaveLength(2)
    expect(expense.paidFor).toEqual([
      expect.objectContaining({ ledgerParticipantId: lpC, shares: 1 }),
    ])

    const removedB = await prisma.sharedExpenseParticipant.findFirstOrThrow({
      where: { sharedExpenseId: draft.id, ledgerParticipantId: lpB },
    })
    expect(removedB.removedAt).not.toBeNull()
    await expect(
      sharedCaller(b).get({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      participantsCaller(b).get({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      sharedCaller(a).get({ sharedExpenseId: draft.id }),
    ).resolves.toBeDefined()

    // Pair-ledger offline revisions for old and new affected pairs bumped.
    expect(
      (await groupRevision(a, b))!.offlineContentRevision > beforeRevisions.ab,
    ).toBe(true)
    expect(
      (await groupRevision(a, c))!.offlineContentRevision > beforeRevisions.ac,
    ).toBe(true)
    expect(
      (await groupRevision(b, c))!.offlineContentRevision > beforeRevisions.bc,
    ).toBe(true)

    // Two previews at version 2: confirming the first makes the second stale.
    const groupD = (
      await prisma.group.findFirstOrThrow({
        where: { groupType: 'FRIEND', friendPairKey: pairKey(a, d) },
        select: { id: true },
      })
    ).id
    const groupE = (
      await prisma.group.findFirstOrThrow({
        where: { groupType: 'FRIEND', friendPairKey: pairKey(a, e) },
        select: { id: true },
      })
    ).id
    const addD = await participantsCaller(a).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: 2,
      addFriendGroupIds: [groupD],
      removeParticipantIds: [],
    })
    const addE = await participantsCaller(a).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: 2,
      addFriendGroupIds: [groupE],
      removeParticipantIds: [],
    })
    await expect(
      participantsCaller(a).confirm({
        confirmationToken: addD.confirmationToken!,
      }),
    ).resolves.toMatchObject({ version: 3 })
    await expect(
      participantsCaller(a).confirm({
        confirmationToken: addE.confirmationToken!,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(
      participantsCaller(a).confirm({
        confirmationToken: addD.confirmationToken!,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('adds and removes pending friends and revokes their access', async () => {
    const { a, b, c } = accountIds
    await makeFriendLedger(a, b)
    await makeFriendLedger(a, c)
    const draft = await startDraft(a, [b])
    const { byAccount } = await participantIds(draft.id)
    const lpB = byAccount.get(b)!
    await sharedCaller(a).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: canonicalExpense({
        title: 'Pending participant accepted expense',
        amount: 2000,
        payer: lpB,
        paidFor: [lpB],
      }),
    })
    const pending = await createFriendLedger({
      callerAccountId: a,
      peer: {
        email: `pending-sep-${runId}@test.example`,
        temporaryName: 'Pending Sep',
      },
      currency: '$',
      currencyCode: 'USD',
    })
    await trackGroup(pending.groupId)
    const version = 1

    const prepared = await participantsCaller(a).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: version,
      addFriendGroupIds: [pending.groupId],
      removeParticipantIds: [],
    })
    expect(prepared.confirmationToken).not.toBeNull()
    const addedEntry = prepared.preview.participants.find(
      (participant) => participant.friendGroupId === pending.groupId,
    )
    expect(addedEntry).toMatchObject({
      change: 'add',
      pending: true,
      name: 'Pending Sep',
    })
    const first = await participantsCaller(a).confirm({
      confirmationToken: prepared.confirmationToken!,
    })
    expect(first.version).toBe(2)
    const pendingRow = await prisma.sharedExpenseParticipant.findFirstOrThrow({
      where: {
        sharedExpenseId: draft.id,
        pendingFriendGroupId: pending.groupId,
      },
      include: { ledgerParticipant: true },
    })
    expect(pendingRow.accountId).toBeNull()
    expect(pendingRow.removedAt).toBeNull()
    expect(pendingRow.ledgerParticipant.displayName).toBe('Pending Sep')
    const details = await sharedCaller(a).get({ sharedExpenseId: draft.id })
    expect(details.sharedExpense.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: pendingRow.ledgerParticipantId,
          pending: true,
          name: 'Pending Sep',
        }),
      ]),
    )

    const removed = await participantsCaller(a).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: 2,
      addFriendGroupIds: [],
      removeParticipantIds: [pendingRow.ledgerParticipantId],
    })
    expect(removed.preview.blockers).toEqual([])
    await participantsCaller(a).confirm({
      confirmationToken: removed.confirmationToken!,
    })
    const removedRow = await prisma.sharedExpenseParticipant.findUniqueOrThrow({
      where: { id: pendingRow.id },
      include: { ledgerParticipant: true },
    })
    expect(removedRow.removedAt).not.toBeNull()
    expect(removedRow.ledgerParticipant.removedAt).not.toBeNull()
  })

  it('resolves and persists the FX snapshot when a participant with a new currency is added', async () => {
    const fxA = `acct-sep-fx-a-${runId}`
    const fxB = `acct-sep-fx-b-${runId}`
    const fxC = `acct-sep-fx-c-${runId}`
    const fxE = `acct-sep-fx-e-${runId}`
    await createAccount(fxA, 'Fiona FX')
    await createAccount(fxB, 'Felix FX')
    await createAccount(fxC, 'Faye FX')
    await createAccount(fxE, 'Fred FX')
    await makeFriendLedger(fxA, fxB)
    await makeFriendLedger(fxA, fxC)
    await makeFriendLedger(fxA, fxE, 'EUR')
    const draft = await startDraft(fxA, [fxB])
    const { byAccount } = await participantIds(draft.id)
    const lpA = byAccount.get(fxA)!
    const lpB = byAccount.get(fxB)!
    await sharedCaller(fxA).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: canonicalExpense({
        title: 'FX participant expansion',
        amount: 3000,
        payer: lpA,
        paidFor: [lpA, lpB],
      }),
    })
    const groupE = (
      await prisma.group.findFirstOrThrow({
        where: { groupType: 'FRIEND', friendPairKey: pairKey(fxA, fxE) },
        select: { id: true },
      })
    ).id
    let fetchCalls = 0
    const fetchImpl = async (
      _date: string,
      base: string,
      quotes?: string[],
    ) => {
      fetchCalls += 1
      expect(base).toBe('USD')
      expect(quotes).toContain('EUR')
      return {
        base,
        date: '2026-12-20',
        rates: { EUR: 0.8 },
      }
    }
    const prepared = await prepareSharedExpenseParticipantChange({
      accountId: fxA,
      sharedExpenseId: draft.id,
      expectedVersion: 1,
      addFriendGroupIds: [groupE],
      removeParticipantIds: [],
      reallocation: {
        paidBy: [],
        paidFor: [],
        includeAddedInPaidFor: true,
      },
      todayIso: '2026-12-25',
      fx: { fetchImpl: fetchImpl as unknown as FiatFetchImpl },
    })
    expect(prepared.preview.blockers).toEqual([])
    expect(prepared.preview.obligations.after).toEqual(
      expect.arrayContaining([expect.objectContaining({ amountMinor: 1000 })]),
    )
    expect(fetchCalls).toBe(1)
    expect(prepared.confirmationToken).not.toBeNull()
    const result = await confirmSharedExpenseParticipantChange({
      confirmationToken: prepared.confirmationToken!,
      accountId: fxA,
    })
    expect(result.version).toBe(2)
    const stored = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
      select: { fxSnapshots: true },
    })
    const snapshots = parseSharedExpenseFxSnapshots(stored.fxSnapshots)
    const eur = snapshots.find((snapshot) => snapshot.to.currencyCode === 'EUR')
    expect(eur).toMatchObject({
      from: { currency: '$', currencyCode: 'USD' },
      to: { currency: '€', currencyCode: 'EUR' },
      rate: 0.8,
      source: 'EXCHANGE',
      lookupDate: '2026-12-20',
      asOfDate: '2026-12-20',
    })
    expect(fetchCalls).toBe(1)
    const paidFor = await prisma.expensePaidFor.findMany({
      where: { expenseId: draft.id },
      orderBy: { ledgerParticipantId: 'asc' },
    })
    expect(paidFor).toHaveLength(3)
    expect(paidFor.map((row) => row.shares)).toEqual([1, 1, 1])
  })
})
