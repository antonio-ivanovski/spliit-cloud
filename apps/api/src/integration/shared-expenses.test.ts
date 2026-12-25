import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { GroupInvitationStatus, GroupMemberStatus, prisma } from '@spliit/db'
import { computePaidForFromItems, getExpenseObligations } from '@spliit/domain'

import { getGroupBalances } from '../lib/api/balances'
import {
  autoAcceptPendingFriendInvitationsForAccount,
  createFriendLedger,
} from '../lib/api/friends'
import {
  deleteSharedExpense,
  SharedExpenseVersionConflictError,
} from '../lib/api/shared-expenses'
import { executeAccountDeletion } from '../lib/auth/account-deletion'
import { loadExpenseReportData } from '../lib/report/loader'
import { buildExpenseReport } from '../lib/report/model'
import { createUploadPresignForAccount, deleteS3Object } from '../routes/upload'
import { groupsRouter } from '../trpc/routers/groups'
import { invitationsRouter } from '../trpc/routers/invitations'
import { overviewRouter } from '../trpc/routers/overview'
import { sharedExpensesRouter } from '../trpc/routers/sharedExpenses'
import { objectExists, probeMaxIO } from './maxio-client'
import { checkDbConnection, testRunId } from './setup'

await checkDbConnection()
const maxioReachable = await probeMaxIO()

function pairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`
}

describe('Shared expenses — real DB', () => {
  const runId = testRunId()
  const accountIds = {
    a: `acct-shared-a-${runId}`,
    b: `acct-shared-b-${runId}`,
    c: `acct-shared-c-${runId}`,
    d: `acct-shared-d-${runId}`,
    e: `acct-shared-e-${runId}`,
  }
  const emails: Record<string, string> = {
    [accountIds.a]: `shared-a-${runId}@test.example`,
    [accountIds.b]: `shared-b-${runId}@test.example`,
    [accountIds.c]: `shared-c-${runId}@test.example`,
    [accountIds.d]: `shared-d-${runId}@test.example`,
    [accountIds.e]: `shared-e-${runId}@test.example`,
  }
  const names: Record<string, string> = {
    [accountIds.a]: 'Alice Shared',
    [accountIds.b]: 'Bob Shared',
    [accountIds.c]: 'Cara Shared',
    [accountIds.d]: 'Dan Shared',
    [accountIds.e]: 'Eve Shared',
  }
  const createdAccountIds = new Set(Object.values(accountIds))
  const trackedGroupIds = new Set<string>()
  const trackedLedgerIds = new Set<string>()
  const s3UrlsToCleanup = new Set<string>()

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

  async function createUser(accountId: string, name: string) {
    const email = emails[accountId] ?? `${accountId}@test.example`
    await prisma.user.create({
      data: { id: accountId, email, emailVerified: true, name },
    })
  }

  async function createTestAccounts(
    entries: Array<{ id: string; name: string }>,
  ) {
    for (const entry of entries) {
      createdAccountIds.add(entry.id)
      emails[entry.id] = `${entry.id}@test.example`
      names[entry.id] = entry.name
      await createUser(entry.id, entry.name)
    }
  }

  async function startDraftTracked(
    accountId: string,
    input: {
      requestId: string
      friendAccountIds?: string[]
      friendGroupIds?: string[]
      currencyCode?: string
    },
  ) {
    const draft = await sharedCaller(accountId).startDraft(input)
    trackedLedgerIds.add(draft.ledgerId)
    return draft
  }

  async function uploadTmpDocument(args: {
    ledgerId: string
    accountId: string
    fileName: string
    content: string
  }) {
    const presign = await createUploadPresignForAccount({
      ledgerId: args.ledgerId,
      fileName: args.fileName,
      contentType: 'image/jpeg',
      fileSize: args.content.length,
      accountId: args.accountId,
    })
    expect(presign.status).toBe(200)
    const body = (await presign.json()) as {
      uploadUrl: string
      fileUrl: string
      key: string
    }
    const put = await fetch(body.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: args.content,
    })
    expect(put.ok).toBe(true)
    const permanentUrl = body.fileUrl.replace('/tmp/', '/documents/')
    s3UrlsToCleanup.add(body.fileUrl)
    s3UrlsToCleanup.add(permanentUrl)
    return {
      ...body,
      permanentKey: body.key.replace(/^tmp\//, 'documents/'),
      permanentUrl,
    }
  }

  async function friendGroupBetween(a: string, b: string) {
    return prisma.group.findFirst({
      where: {
        groupType: 'FRIEND',
        friendPairKey: pairKey(a, b),
      },
      include: {
        ledger: true,
        members: {
          where: { status: GroupMemberStatus.ACTIVE },
          include: { ledgerParticipant: true },
        },
      },
    })
  }

  function participantMap(
    group: NonNullable<Awaited<ReturnType<typeof friendGroupBetween>>>,
  ): Map<string, string> {
    return new Map(
      group.members.flatMap((member) =>
        member.ledgerParticipant
          ? [[member.accountId, member.ledgerParticipant.id] as const]
          : [],
      ),
    )
  }

  async function makeFriendLedger(a: string, b: string, currencyCode = 'USD') {
    const result = await createFriendLedger({
      callerAccountId: a,
      peer: { accountId: b },
      currency: currencyCode === 'USD' ? '$' : '€',
      currencyCode,
    })
    trackedGroupIds.add(result.groupId)
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: result.groupId },
      include: { ledger: true },
    })
    trackedLedgerIds.add(group.ledgerId)
    return result.groupId
  }

  async function trackFriendGroup(groupId: string) {
    trackedGroupIds.add(groupId)
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
      select: { ledgerId: true },
    })
    trackedLedgerIds.add(group.ledgerId)
    return group.ledgerId
  }

  function canonicalExpenseInput(args: {
    title: string
    amount: number
    payer: string
    paidFor: string[]
    category?: string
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
      category: args.category ?? ('general' as const),
      splitMode: 'EVENLY' as const,
      expenseDate: new Date('2026-12-20T10:00:00.000Z').toISOString(),
      expenseTimeZone: 'UTC',
      documents: [],
      recurrenceRule: 'NONE' as const,
    }
  }

  beforeAll(async () => {
    await createUser(accountIds.a, names[accountIds.a]!)
    await createUser(accountIds.b, names[accountIds.b]!)
    await createUser(accountIds.c, names[accountIds.c]!)
    await createUser(accountIds.d, names[accountIds.d]!)
    await createUser(accountIds.e, names[accountIds.e]!)
  })

  afterAll(async () => {
    // Sweep any pair ledgers auto-created by reconciliation mid-test failures
    // and any shared-expense ledgers (including drafts) created by these users.
    const discoveredGroups = await prisma.group
      .findMany({
        where: {
          members: {
            some: { accountId: { in: [...createdAccountIds] } },
          },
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
    await prisma.accountDeletionRequest
      .deleteMany({ where: { accountId: { in: [...createdAccountIds] } } })
      .catch(() => {})
    await prisma.user
      .deleteMany({ where: { id: { in: [...createdAccountIds] } } })
      .catch(() => {})
    for (const url of s3UrlsToCleanup) {
      await deleteS3Object(url).catch(() => {})
    }
  })

  it('supports the full draft/create/balance/comments/update/delete flow', async () => {
    const a = accountIds.a
    const b = accountIds.b
    const c = accountIds.c
    const d = accountIds.d
    const e = accountIds.e

    const abGroupId = await makeFriendLedger(a, b)
    const acGroupId = await makeFriendLedger(a, c)
    const aeGroupId = await makeFriendLedger(a, e, 'EUR')

    // friends query lists active friend ledgers with their currency.
    const friendChoices = await sharedCaller(a).friends()
    expect(friendChoices.friends).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          friendGroupId: abGroupId,
          accountId: b,
          name: names[b],
          image: null,
          currency: '$',
          currencyCode: 'USD',
          pending: false,
        }),
        expect.objectContaining({
          friendGroupId: acGroupId,
          accountId: c,
          name: names[c],
          image: null,
          currency: '$',
          currencyCode: 'USD',
          pending: false,
        }),
        expect.objectContaining({
          friendGroupId: aeGroupId,
          accountId: e,
          name: names[e],
          image: null,
          currency: '€',
          currencyCode: 'EUR',
          pending: false,
        }),
      ]),
    )

    // startDraft rejects missing active friend ledgers for legacy account ids,
    // while mixed currencies are supported with first-ledger fallback or an
    // explicit currencyCode match.
    await expect(
      sharedCaller(a).startDraft({
        requestId: crypto.randomUUID(),
        friendAccountIds: [d],
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    const mixedDraft = await startDraftTracked(a, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [b, e],
    })
    expect(mixedDraft.currency).toBe('$')
    expect(mixedDraft.currencyCode).toBe('USD')
    await expect(
      sharedCaller(a).deleteDraft({ sharedExpenseId: mixedDraft.id }),
    ).resolves.toEqual({})
    const mixedEurDraft = await startDraftTracked(a, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [b, e],
      currencyCode: 'EUR',
    })
    expect(mixedEurDraft.currency).toBe('€')
    expect(mixedEurDraft.currencyCode).toBe('EUR')
    await expect(
      sharedCaller(a).deleteDraft({ sharedExpenseId: mixedEurDraft.id }),
    ).resolves.toEqual({})

    const draftRequestId = crypto.randomUUID()
    const draft = await startDraftTracked(a, {
      requestId: draftRequestId,
      friendAccountIds: [b, c],
    })
    expect(draft.currency).toBe('$')
    expect(draft.currencyCode).toBe('USD')
    expect(
      draft.participants.map((participant) => participant.accountId),
    ).toEqual([a, b, c])
    const replay = await sharedCaller(a).startDraft({
      requestId: draftRequestId,
      friendAccountIds: [b, c],
    })
    expect(replay.id).toBe(draft.id)

    // No Group is created for the shared expense.
    const draftLedger = await prisma.ledger.findUniqueOrThrow({
      where: { id: draft.ledgerId },
      include: { group: true },
    })
    expect(draftLedger.group).toBeNull()

    // Draft visibility and upload presign authorization.
    const draftGet = await sharedCaller(b).get({
      sharedExpenseId: draft.id,
    })
    expect(draftGet.sharedExpense).toMatchObject({
      id: draft.id,
      isDraft: true,
      canEdit: true,
      canDelete: true,
      expense: null,
    })
    await expect(
      sharedCaller(d).get({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    const allowedPresign = await createUploadPresignForAccount({
      ledgerId: draft.ledgerId,
      fileName: 'receipt.jpg',
      contentType: 'image/jpeg',
      fileSize: 1024,
      accountId: b,
    })
    expect(allowedPresign.status).toBe(200)
    const forbiddenPresign = await createUploadPresignForAccount({
      ledgerId: draft.ledgerId,
      fileName: 'receipt.jpg',
      contentType: 'image/jpeg',
      fileSize: 1024,
      accountId: d,
    })
    expect(forbiddenPresign.status).toBe(403)

    const participantByAccount = new Map(
      draft.participants.map((participant) => [
        participant.accountId,
        participant.id,
      ]),
    )
    const lpA = participantByAccount.get(a)!
    const lpB = participantByAccount.get(b)!
    const lpC = participantByAccount.get(c)!

    // Invalid creates are rejected without consuming the draft.
    await expect(
      sharedCaller(a).create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpenseInput({
          title: 'Settle up',
          amount: 3000,
          payer: lpB,
          paidFor: [lpB, lpC],
          category: 'settlement',
        }) as never,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(
      sharedCaller(d).create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpenseInput({
          title: 'Outsider',
          amount: 3000,
          payer: lpB,
          paidFor: [lpB, lpC],
        }) as never,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // B pays 3000 for B and C evenly: C owes B 1500. The missing B-C friend
    // ledger is created in the same transaction (no FRIEND_ADDED notice).
    const createRequestId = crypto.randomUUID()
    const created = await sharedCaller(a).create({
      sharedExpenseId: draft.id,
      requestId: createRequestId,
      expense: canonicalExpenseInput({
        title: 'Taxi',
        amount: 3000,
        payer: lpB,
        paidFor: [lpB, lpC],
      }) as never,
    })
    expect(created).toEqual({ expenseId: draft.id, version: 1 })
    const idempotentReplay = await sharedCaller(a).create({
      sharedExpenseId: draft.id,
      requestId: createRequestId,
      expense: canonicalExpenseInput({
        title: 'Taxi',
        amount: 3000,
        payer: lpB,
        paidFor: [lpB, lpC],
      }) as never,
    })
    expect(idempotentReplay).toEqual(created)

    const bcGroup = await friendGroupBetween(b, c)
    expect(bcGroup).not.toBeNull()
    expect(bcGroup!.ledger.currencyCode).toBe('USD')
    expect(bcGroup!.members).toHaveLength(2)
    trackedGroupIds.add(bcGroup!.id)
    trackedLedgerIds.add(bcGroup!.ledgerId)
    const bcParticipants = participantMap(bcGroup!)
    const bcB = bcParticipants.get(b)!
    const bcC = bcParticipants.get(c)!

    const canonicalGet = await sharedCaller(c).get({
      sharedExpenseId: draft.id,
    })
    expect(canonicalGet.sharedExpense).toMatchObject({
      id: draft.id,
      ledgerId: draft.ledgerId,
      expenseId: created.expenseId,
      isDraft: false,
      canEdit: true,
      canDelete: true,
      currency: '$',
      currencyCode: 'USD',
      createdByAccountId: a,
    })
    expect(canonicalGet.sharedExpense.participants).toHaveLength(3)
    expect(canonicalGet.sharedExpense.expense).toMatchObject({
      id: created.expenseId,
      title: 'Taxi',
      amount: 3000,
      version: 1,
      createdByAccountId: a,
      permissions: {
        canEdit: true,
        canDelete: true,
        canManageRecurrence: false,
      },
    })

    // Pairwise projection: only the B-C pair ledger carries the obligation.
    expect(await getGroupBalances(abGroupId)).toEqual({})
    const bcBalances = await getGroupBalances(bcGroup!.id)
    expect(bcBalances[bcB]?.total).toBe(1500)
    expect(bcBalances[bcC]?.total).toBe(-1500)

    const listBalances = await groupsCaller(b).balances.list({
      groupId: bcGroup!.id,
    })
    expect(listBalances.balances[bcB]?.total).toBe(1500)
    expect(listBalances.balances[bcC]?.total).toBe(-1500)
    expect(
      listBalances.currencyBalances.find(
        (bucket) => bucket.currencyCode === 'USD',
      )?.suggestedSettlements,
    ).toEqual([{ from: bcC, to: bcB, amount: 1500 }])
    expect(
      listBalances.participants.find((participant) => participant.id === bcB)
        ?.name,
    ).toBe(names[b])

    const cardFromB = await sharedCaller(b).listForFriend({
      friendAccountId: c,
    })
    expect(cardFromB.sharedExpenses).toHaveLength(1)
    expect(cardFromB.sharedExpenses[0]).toMatchObject({
      id: draft.id,
      title: 'Taxi',
      amount: 3000,
      expenseTimeZone: 'UTC',
      categoryId: 'general',
      currency: '$',
      currencyCode: 'USD',
      yourShare: 1500,
    })
    expect(cardFromB.sharedExpenses[0]!.participants).toHaveLength(3)
    expect(
      cardFromB.sharedExpenses[0]!.paidByList[0]?.ledgerParticipant.name,
    ).toBe(names[b])

    // Comments follow group-expense shapes and author-only deletion.
    const createdComment = await sharedCaller(a).comments.create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      body: '  Paid by Bob  ',
    })
    expect(createdComment.comment).toMatchObject({
      body: 'Paid by Bob',
      canDelete: true,
      author: { accountId: a, name: names[a] },
    })
    const listedComments = await sharedCaller(b).comments.list({
      sharedExpenseId: draft.id,
    })
    expect(listedComments.comments).toHaveLength(1)
    expect(listedComments.comments[0]).toMatchObject({
      id: createdComment.comment.id,
      body: 'Paid by Bob',
      canDelete: false,
    })
    await expect(
      sharedCaller(b).comments.delete({
        sharedExpenseId: draft.id,
        commentId: createdComment.comment.id,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      sharedCaller(a).comments.delete({
        sharedExpenseId: draft.id,
        commentId: createdComment.comment.id,
      }),
    ).resolves.toEqual({})

    // Update: B pays 3000 for A, B, C. A and C now each owe B 1000.
    const abBeforeUpdate = (
      await prisma.group.findUniqueOrThrow({ where: { id: abGroupId } })
    ).offlineContentRevision
    const bcBeforeUpdate = (
      await prisma.group.findUniqueOrThrow({ where: { id: bcGroup!.id } })
    ).offlineContentRevision
    const updated = await sharedCaller(c).update({
      sharedExpenseId: draft.id,
      expenseId: created.expenseId,
      expectedVersion: 1,
      expense: canonicalExpenseInput({
        title: 'Taxi updated',
        amount: 3000,
        payer: lpB,
        paidFor: [lpA, lpB, lpC],
      }) as never,
    })
    expect(updated).toEqual({ expenseId: created.expenseId, version: 2 })

    const abGroup = await friendGroupBetween(a, b)
    const abParticipants = participantMap(abGroup!)
    const abA = abParticipants.get(a)!
    const abB = abParticipants.get(b)!
    expect(await getGroupBalances(abGroupId)).toMatchObject({
      [abA]: { total: -1000 },
      [abB]: { total: 1000 },
    })
    expect(await getGroupBalances(bcGroup!.id)).toMatchObject({
      [bcB]: { total: 1000 },
      [bcC]: { total: -1000 },
    })
    expect(
      (await prisma.group.findUniqueOrThrow({ where: { id: abGroupId } }))
        .offlineContentRevision > abBeforeUpdate,
    ).toBe(true)
    expect(
      (await prisma.group.findUniqueOrThrow({ where: { id: bcGroup!.id } }))
        .offlineContentRevision > bcBeforeUpdate,
    ).toBe(true)

    await expect(
      sharedCaller(c).update({
        sharedExpenseId: draft.id,
        expenseId: created.expenseId,
        expectedVersion: 1,
        expense: canonicalExpenseInput({
          title: 'Stale edit',
          amount: 3000,
          payer: lpB,
          paidFor: [lpA, lpB, lpC],
        }) as never,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    // Overview and offline reads include the derived obligation.
    const overview = await overviewRouter.createCaller(makeAuth(b)).get()
    expect(
      overview.groups.find((group) => group.id === bcGroup!.id)
        ?.financialSummary,
    ).toMatchObject({
      expenseCount: 0,
      netBalance: 1000,
      state: 'OWED_TO_YOU',
    })
    expect(
      overview.stats.peopleBalances
        .find((person) => person.name === names[a])
        ?.currencies.find((currency) => currency.currencyCode === 'USD')
        ?.netAmount,
    ).toBe(1000)
    expect(
      overview.stats.peopleBalances
        .find((person) => person.name === names[c])
        ?.currencies.find((currency) => currency.currencyCode === 'USD')
        ?.netAmount,
    ).toBe(1000)
    const catalog = await groupsCaller(b).offlineCatalog()
    expect(
      catalog.groups.find((entry) => entry.overview.id === bcGroup!.id)
        ?.overview.financialSummary.netBalance,
    ).toBe(1000)
    const snapshot = await groupsCaller(b).offlineSnapshot({
      groupId: bcGroup!.id,
    })
    expect(snapshot.balances.balances[bcB]?.total).toBe(1000)
    expect(snapshot.balances.balances[bcC]?.total).toBe(-1000)

    // Friend-ledger deletion is blocked while a shared expense is live.
    await expect(
      groupsCaller(b).delete({ groupId: bcGroup!.id }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })

    const revisionBeforeDelete = (
      await prisma.group.findUniqueOrThrow({ where: { id: bcGroup!.id } })
    ).offlineContentRevision
    await expect(
      sharedCaller(c).delete({ sharedExpenseId: draft.id }),
    ).resolves.toEqual({})
    expect(
      (await prisma.group.findUniqueOrThrow({ where: { id: bcGroup!.id } }))
        .offlineContentRevision > revisionBeforeDelete,
    ).toBe(true)
    expect(
      await prisma.sharedExpense.findUnique({ where: { id: draft.id } }),
    ).toBeNull()
    expect(
      await prisma.ledger.findUnique({ where: { id: draft.ledgerId } }),
    ).toBeNull()
    expect(
      await prisma.group.findUnique({ where: { id: bcGroup!.id } }),
    ).not.toBeNull()
    expect(await getGroupBalances(abGroupId)).toEqual({})
    expect(await getGroupBalances(bcGroup!.id)).toEqual({})

    // Now the pair ledger can be scheduled for deletion again.
    const scheduled = await groupsCaller(b).delete({ groupId: bcGroup!.id })
    expect(scheduled.scheduledDeletionAt).toBeInstanceOf(Date)
    await groupsCaller(b).cancelDeletion({ groupId: bcGroup!.id })

    // Draft delete path.
    const secondDraft = await startDraftTracked(a, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [b, c],
    })
    await expect(
      sharedCaller(c).deleteDraft({ sharedExpenseId: secondDraft.id }),
    ).resolves.toEqual({})
    await expect(
      sharedCaller(a).get({ sharedExpenseId: secondDraft.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // Itemized multi-payer create: balances derive from item shares across
    // multiple creditors and project onto each affected pair ledger.
    const itemDraft = await startDraftTracked(a, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [b, c],
    })
    const ilpA = itemDraft.participants.find((p) => p.accountId === a)!.id
    const ilpB = itemDraft.participants.find((p) => p.accountId === b)!.id
    const ilpC = itemDraft.participants.find((p) => p.accountId === c)!.id
    const itemizedCreate = await sharedCaller(a).create({
      sharedExpenseId: itemDraft.id,
      requestId: crypto.randomUUID(),
      expense: {
        title: 'Groceries',
        amount: 3000,
        paidByList: [
          { participant: ilpB, shares: 2000 },
          { participant: ilpC, shares: 1000 },
        ],
        paidBySplitMode: 'BY_AMOUNT',
        isMultiPayer: true,
        paidFor: [{ participant: ilpA, shares: 1 }],
        category: 'general',
        splitMode: 'ITEMIZED',
        expenseDate: new Date('2026-12-21T10:00:00.000Z').toISOString(),
        expenseTimeZone: 'UTC',
        documents: [],
        recurrenceRule: 'NONE',
        items: [
          {
            title: 'Bread',
            unitPrice: 2000,
            quantity: 1000,
            amount: 2000,
            splitMode: 'EVENLY',
            paidFor: [
              { participant: ilpA, shares: 1 },
              { participant: ilpB, shares: 1 },
            ],
          },
          {
            title: 'Milk',
            unitPrice: 1000,
            quantity: 1000,
            amount: 1000,
            splitMode: 'EVENLY',
            paidFor: [
              { participant: ilpB, shares: 1 },
              { participant: ilpC, shares: 1 },
            ],
          },
        ],
      } as never,
    })
    const itemizedGet = await sharedCaller(b).get({
      sharedExpenseId: itemDraft.id,
    })
    expect(itemizedGet.sharedExpense.expense?.items).toHaveLength(2)
    expect(itemizedGet.sharedExpense.expense?.splitMode).toBe('ITEMIZED')
    const abAfterItemized = participantMap((await friendGroupBetween(a, b))!)
    const acAfterItemized = participantMap((await friendGroupBetween(a, c))!)
    expect(await getGroupBalances(abGroupId)).toMatchObject({
      [abAfterItemized.get(a)!]: { total: -500 },
      [abAfterItemized.get(b)!]: { total: 500 },
    })
    expect(await getGroupBalances(acGroupId)).toMatchObject({
      [acAfterItemized.get(a)!]: { total: -500 },
      [acAfterItemized.get(c)!]: { total: 500 },
    })
    expect(await getGroupBalances(bcGroup!.id)).toEqual({})
    await expect(
      sharedCaller(a).delete({ sharedExpenseId: itemDraft.id }),
    ).resolves.toEqual({})
    expect(itemizedCreate.version).toBe(1)
  })

  it('supports mixed-currency create/edit/delete across USD and EUR ledgers with frozen manual rates', async () => {
    const m1 = `acct-shared-mx1-${runId}`
    const m2 = `acct-shared-mx2-${runId}`
    const m3 = `acct-shared-mx3-${runId}`
    await createTestAccounts([
      { id: m1, name: 'Mila Mixed' },
      { id: m2, name: 'Nico Mixed' },
      { id: m3, name: 'Orla Mixed' },
    ])
    const m12GroupId = await makeFriendLedger(m1, m2, 'USD')
    const m13GroupId = await makeFriendLedger(m1, m3, 'EUR')
    const draft = await startDraftTracked(m1, {
      requestId: crypto.randomUUID(),
      friendGroupIds: [m12GroupId, m13GroupId],
      currencyCode: 'USD',
    })
    expect(draft.currencyCode).toBe('USD')
    const lpM1 = draft.participants.find((p) => p.accountId === m1)!.id
    const lpM2 = draft.participants.find((p) => p.accountId === m2)!.id
    const lpM3 = draft.participants.find((p) => p.accountId === m3)!.id
    const mixedExpense = (title: string, amount: number) => ({
      ...canonicalExpenseInput({
        title,
        amount,
        payer: lpM1,
        paidFor: [lpM2, lpM3],
      }),
      expenseDate: new Date('2026-01-15T10:00:00.000Z').toISOString(),
    })
    const eurRate = {
      destination: { currency: '€', currencyCode: 'EUR' },
      rate: 0.9,
    }

    const created = await sharedCaller(m1).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: mixedExpense('Mixed trip', 9000) as never,
      manualRates: [eurRate],
    })
    expect(created).toEqual({ expenseId: draft.id, version: 1 })

    const storedSnapshots = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
      select: { fxSnapshots: true },
    })
    expect(storedSnapshots.fxSnapshots).toEqual({
      version: 1,
      snapshots: [
        {
          from: { currency: '$', currencyCode: 'USD' },
          to: { currency: '€', currencyCode: 'EUR' },
          rate: 0.9,
          source: 'CUSTOM',
          lookupDate: '2026-01-15',
          asOfDate: '2026-01-15',
          expenseDate: '2026-01-15',
        },
      ],
    })

    const m12Group = await friendGroupBetween(m1, m2)
    const m13Group = await friendGroupBetween(m1, m3)
    const m12 = participantMap(m12Group!)
    const m13 = participantMap(m13Group!)
    expect(await getGroupBalances(m12GroupId)).toMatchObject({
      [m12.get(m1)!]: { total: 4500 },
      [m12.get(m2)!]: { total: -4500 },
    })
    expect(await getGroupBalances(m13GroupId)).toMatchObject({
      [m13.get(m1)!]: { total: 4050 },
      [m13.get(m3)!]: { total: -4050 },
    })

    const initialDetail = await sharedCaller(m3).get({
      sharedExpenseId: draft.id,
    })
    expect(initialDetail.sharedExpense.fxSnapshots).toEqual([
      expect.objectContaining({
        from: { currency: '$', currencyCode: 'USD' },
        to: { currency: '€', currencyCode: 'EUR' },
        rate: 0.9,
        source: 'CUSTOM',
      }),
    ])
    expect(
      initialDetail.sharedExpense.activities.map((activity) => activity.type),
    ).toContain('EXPENSE_CREATED')

    // Unrelated edit without manualRates preserves the frozen snapshot and
    // re-projects the new amount through it without a live FX lookup.
    const updated = await sharedCaller(m2).update({
      sharedExpenseId: draft.id,
      expenseId: created.expenseId,
      expectedVersion: 1,
      expense: mixedExpense('Mixed trip edited', 10000) as never,
    })
    expect(updated).toEqual({ expenseId: draft.id, version: 2 })
    expect(await getGroupBalances(m12GroupId)).toMatchObject({
      [m12.get(m1)!]: { total: 5000 },
      [m12.get(m2)!]: { total: -5000 },
    })
    expect(await getGroupBalances(m13GroupId)).toMatchObject({
      [m13.get(m1)!]: { total: 4500 },
      [m13.get(m3)!]: { total: -4500 },
    })
    const afterPreservedEdit = await sharedCaller(m1).get({
      sharedExpenseId: draft.id,
    })
    expect(afterPreservedEdit.sharedExpense.fxSnapshots).toEqual([
      expect.objectContaining({ rate: 0.9, source: 'CUSTOM' }),
    ])
    expect(
      afterPreservedEdit.sharedExpense.activities.map(
        (activity) => activity.type,
      ),
    ).toContain('EXPENSE_UPDATED')
    const updatedActivity = await prisma.activity.findFirstOrThrow({
      where: { ledgerId: draft.ledgerId, type: 'EXPENSE_UPDATED' },
      orderBy: { time: 'desc' },
    })
    const updatedActivityData = updatedActivity.data as {
      changedFields?: string[]
      changes?: Array<{
        field: string
        before?: string | null
        after?: string | null
      }>
    }
    expect(updatedActivityData.changedFields).toEqual(
      expect.arrayContaining(['title', 'amount']),
    )
    expect(updatedActivityData.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'title',
          before: 'Mixed trip',
          after: 'Mixed trip edited',
        }),
        expect.objectContaining({
          field: 'amount',
          before: 'USD 90.00',
          after: 'USD 100.00',
        }),
      ]),
    )

    // An explicit manual rate overrides the frozen snapshot on update.
    const updatedAgain = await sharedCaller(m1).update({
      sharedExpenseId: draft.id,
      expenseId: created.expenseId,
      expectedVersion: 2,
      expense: mixedExpense('Mixed trip manual', 10000) as never,
      manualRates: [
        { destination: { currency: '€', currencyCode: 'EUR' }, rate: 0.8 },
      ],
    })
    expect(updatedAgain).toEqual({ expenseId: draft.id, version: 3 })
    expect(await getGroupBalances(m13GroupId)).toMatchObject({
      [m13.get(m1)!]: { total: 4000 },
      [m13.get(m3)!]: { total: -4000 },
    })
    const finalSnapshots = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
      select: { fxSnapshots: true },
    })
    expect(finalSnapshots.fxSnapshots).toMatchObject({
      version: 1,
      snapshots: [{ rate: 0.8, source: 'CUSTOM' }],
    })

    // The locked delete re-checks both sealed identity fields atomically.
    await expect(
      deleteSharedExpense({
        sharedExpenseId: draft.id,
        accountId: m1,
        expectedExpenseId: draft.id,
        expectedVersion: 2,
      }),
    ).rejects.toBeInstanceOf(SharedExpenseVersionConflictError)
    await expect(
      deleteSharedExpense({
        sharedExpenseId: draft.id,
        accountId: m1,
        expectedExpenseId: 'other-expense',
        expectedVersion: 3,
      }),
    ).rejects.toBeInstanceOf(SharedExpenseVersionConflictError)
    expect(
      await prisma.sharedExpense.findUnique({ where: { id: draft.id } }),
    ).not.toBeNull()

    await expect(
      deleteSharedExpense({
        sharedExpenseId: draft.id,
        accountId: m1,
        expectedExpenseId: draft.id,
        expectedVersion: 3,
      }),
    ).resolves.toEqual({})
    expect(
      await prisma.sharedExpense.findUnique({ where: { id: draft.id } }),
    ).toBeNull()
    expect(
      await prisma.ledger.findUnique({ where: { id: draft.ledgerId } }),
    ).toBeNull()
    expect(await getGroupBalances(m12GroupId)).toEqual({})
    expect(await getGroupBalances(m13GroupId)).toEqual({})
    expect(
      await prisma.group.findUnique({ where: { id: m12GroupId } }),
    ).not.toBeNull()
    expect(
      await prisma.group.findUnique({ where: { id: m13GroupId } }),
    ).not.toBeNull()
    // A foreign-currency expense (EUR entered into the USD shared ledger) is
    // accepted with a custom conversion and freezes its EUR->USD FX snapshot
    // for the USD pair ledger while the EUR pair ledger stays identity.
    const foreignDraft = await startDraftTracked(m1, {
      requestId: crypto.randomUUID(),
      friendGroupIds: [m12GroupId, m13GroupId],
      currencyCode: 'USD',
    })
    const fLpM1 = foreignDraft.participants.find((p) => p.accountId === m1)!.id
    const fLpM2 = foreignDraft.participants.find((p) => p.accountId === m2)!.id
    const fLpM3 = foreignDraft.participants.find((p) => p.accountId === m3)!.id
    const foreignCreated = await sharedCaller(m1).create({
      sharedExpenseId: foreignDraft.id,
      requestId: crypto.randomUUID(),
      expense: {
        ...canonicalExpenseInput({
          title: 'Euro receipt',
          amount: 1000,
          payer: fLpM1,
          paidFor: [fLpM2, fLpM3],
        }),
        conversion: { type: 'custom', currency: 'EUR', rate: 1.1 },
        expenseDate: new Date('2026-01-17T10:00:00.000Z').toISOString(),
      } as never,
      manualRates: [
        { destination: { currency: '$', currencyCode: 'USD' }, rate: 1.1 },
      ],
    })
    expect(foreignCreated).toEqual({
      expenseId: foreignDraft.id,
      version: 1,
    })
    expect(await getGroupBalances(m12GroupId)).toMatchObject({
      [m12.get(m1)!]: { total: 550 },
      [m12.get(m2)!]: { total: -550 },
    })
    expect(await getGroupBalances(m13GroupId)).toMatchObject({
      [m13.get(m1)!]: { total: 500 },
      [m13.get(m3)!]: { total: -500 },
    })
    const foreignDetail = await sharedCaller(m2).get({
      sharedExpenseId: foreignDraft.id,
    })
    expect(foreignDetail.sharedExpense.expense).toMatchObject({
      amount: 1100,
      originalAmount: 1000,
      originalCurrency: 'EUR',
      conversionSource: 'CUSTOM',
    })
    expect(foreignDetail.sharedExpense.fxSnapshots).toEqual([
      expect.objectContaining({
        from: { currency: '€', currencyCode: 'EUR' },
        to: { currency: '$', currencyCode: 'USD' },
        rate: 1.1,
        source: 'CUSTOM',
        lookupDate: '2026-01-17',
      }),
    ])
    await expect(
      sharedCaller(m1).delete({ sharedExpenseId: foreignDraft.id }),
    ).resolves.toEqual({})
  })

  it('allows signed refunds and income while rejecting settlement shared expenses', async () => {
    const r1 = `acct-shared-rf1-${runId}`
    const r2 = `acct-shared-rf2-${runId}`
    await createTestAccounts([
      { id: r1, name: 'Remy Refund' },
      { id: r2, name: 'Sasha Refund' },
    ])
    const groupId = await makeFriendLedger(r1, r2, 'USD')
    const draft = await startDraftTracked(r1, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [r2],
    })
    const lpR1 = draft.participants.find((p) => p.accountId === r1)!.id
    const lpR2 = draft.participants.find((p) => p.accountId === r2)!.id
    const signedExpense = (
      title: string,
      amount: number,
      category: 'general' | 'income' | 'settlement' = 'income',
    ) => ({
      ...canonicalExpenseInput({
        title,
        amount,
        payer: lpR1,
        paidFor: [lpR1, lpR2],
        category,
      }),
      expenseDate: new Date('2026-01-16T10:00:00.000Z').toISOString(),
    })

    await expect(
      sharedCaller(r1).create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: signedExpense('Settle refund', -6000, 'settlement') as never,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    const created = await sharedCaller(r1).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: signedExpense('Refund', -6000) as never,
    })
    expect(created).toEqual({ expenseId: draft.id, version: 1 })

    const group = await friendGroupBetween(r1, r2)
    const participants = participantMap(group!)
    expect(await getGroupBalances(groupId)).toMatchObject({
      [participants.get(r1)!]: { total: -3000 },
      [participants.get(r2)!]: { total: 3000 },
    })
    const detail = await sharedCaller(r2).get({
      sharedExpenseId: draft.id,
    })
    expect(detail.sharedExpense.expense).toMatchObject({
      amount: -6000,
      categoryId: 'income',
    })

    const updated = await sharedCaller(r1).update({
      sharedExpenseId: draft.id,
      expenseId: created.expenseId,
      expectedVersion: 1,
      expense: signedExpense('Refund adjusted', -8000) as never,
    })
    expect(updated).toEqual({ expenseId: draft.id, version: 2 })
    expect(await getGroupBalances(groupId)).toMatchObject({
      [participants.get(r1)!]: { total: -4000 },
      [participants.get(r2)!]: { total: 4000 },
    })
    const updatedActivityCount = await prisma.activity.count({
      where: { ledgerId: draft.ledgerId, type: 'EXPENSE_UPDATED' },
    })
    expect(updatedActivityCount).toBe(1)
    const noOpUpdate = await sharedCaller(r1).update({
      sharedExpenseId: draft.id,
      expenseId: created.expenseId,
      expectedVersion: 2,
      expense: signedExpense('Refund adjusted', -8000) as never,
    })
    expect(noOpUpdate).toEqual({ expenseId: draft.id, version: 3 })
    expect(
      await prisma.activity.count({
        where: { ledgerId: draft.ledgerId, type: 'EXPENSE_UPDATED' },
      }),
    ).toBe(updatedActivityCount)
    await expect(
      sharedCaller(r1).delete({ sharedExpenseId: draft.id }),
    ).resolves.toEqual({})

    // A sealed draft delete seals both null identity fields and rejects any
    // non-null expectation without deleting the draft.
    const draftOnly = await startDraftTracked(r1, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [r2],
    })
    await expect(
      deleteSharedExpense({
        sharedExpenseId: draftOnly.id,
        accountId: r1,
        expectedExpenseId: 'not-a-draft',
        expectedVersion: null,
      }),
    ).rejects.toBeInstanceOf(SharedExpenseVersionConflictError)
    await expect(
      deleteSharedExpense({
        sharedExpenseId: draftOnly.id,
        accountId: r1,
        expectedExpenseId: null,
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(SharedExpenseVersionConflictError)
    expect(
      await prisma.sharedExpense.findUnique({ where: { id: draftOnly.id } }),
    ).not.toBeNull()
    await expect(
      deleteSharedExpense({
        sharedExpenseId: draftOnly.id,
        accountId: r1,
        expectedExpenseId: null,
        expectedVersion: null,
      }),
    ).resolves.toEqual({})
    expect(
      await prisma.sharedExpense.findUnique({ where: { id: draftOnly.id } }),
    ).toBeNull()
  })

  it('migrates shared participants on account deletion and revokes access', async () => {
    const f = `acct-shared-f-${runId}`
    const g = `acct-shared-g-${runId}`
    createdAccountIds.add(f)
    createdAccountIds.add(g)
    emails[f] = `shared-f-${runId}@test.example`
    emails[g] = `shared-g-${runId}@test.example`
    names[f] = 'Frank Shared'
    names[g] = 'Grace Shared'
    await createUser(f, names[f])
    await createUser(g, names[g])
    const fgGroupId = await makeFriendLedger(f, g)

    const draft = await startDraftTracked(f, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [g],
    })
    const lpF = draft.participants.find((p) => p.accountId === f)!.id
    const lpG = draft.participants.find((p) => p.accountId === g)!.id
    await sharedCaller(f).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: canonicalExpenseInput({
        title: 'Shared bill',
        amount: 1000,
        payer: lpF,
        paidFor: [lpF, lpG],
      }) as never,
    })

    await prisma.accountDeletionRequest.create({
      data: {
        accountId: g,
        emailSnapshot: emails[g]!,
        displayNameSnapshot: names[g]!,
        keepDisplayName: false,
        settleBalances: true,
        executeAt: new Date(0),
        status: 'PENDING',
      },
    })
    const now = new Date()
    await expect(executeAccountDeletion(g, null, now)).resolves.toEqual({
      executed: true,
    })

    const sharedParticipant = await prisma.sharedExpenseParticipant.findFirst({
      where: { sharedExpenseId: draft.id, ledgerParticipantId: lpG },
    })
    expect(sharedParticipant?.accountId).toBeNull()
    expect(sharedParticipant?.removedAt).not.toBeNull()
    const ledgerParticipant = await prisma.ledgerParticipant.findUniqueOrThrow({
      where: { id: lpG },
    })
    expect(ledgerParticipant.kind).toBe('UNLINKED_PARTICIPANT')
    expect(ledgerParticipant.displayName).toBe('Deleted member')
    expect(ledgerParticipant.removedAt).not.toBeNull()

    expect(
      await prisma.sharedExpense.findUnique({ where: { id: draft.id } }),
    ).not.toBeNull()
    expect(await prisma.user.findUnique({ where: { id: g } })).toBeNull()

    const remainingGet = await sharedCaller(f).get({
      sharedExpenseId: draft.id,
    })
    expect(remainingGet.sharedExpense.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: lpG,
          accountId: null,
          name: 'Deleted member',
          removed: true,
        }),
      ]),
    )
    await expect(
      sharedCaller(g).get({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // Active remaining participant can still delete the shared expense.
    await expect(
      sharedCaller(f).delete({ sharedExpenseId: draft.id }),
    ).resolves.toEqual({})
    // Pair ledger F-G survives account erasure and cleanup.
    expect(
      await prisma.group.findUnique({ where: { id: fgGroupId } }),
    ).not.toBeNull()
  })

  it.each([true, false])(
    'releases shared obligations on account erasure without a phantom native balance (settle=%s)',
    async (settleBalances) => {
      const eraser = `acct-shared-erase-${settleBalances}-${runId}`
      const survivor = `acct-shared-survive-${settleBalances}-${runId}`
      await createTestAccounts([
        { id: eraser, name: 'Eraser Shared' },
        { id: survivor, name: 'Survivor Shared' },
      ])
      const pairGroupId = await makeFriendLedger(eraser, survivor)
      const pairGroup = await friendGroupBetween(eraser, survivor)
      const survivorPairParticipant = participantMap(pairGroup!).get(survivor)!
      const pairLedgerId = pairGroup!.ledgerId

      const draft = await startDraftTracked(eraser, {
        requestId: crypto.randomUUID(),
        friendAccountIds: [survivor],
      })
      const lpE = draft.participants.find((p) => p.accountId === eraser)!.id
      const lpS = draft.participants.find((p) => p.accountId === survivor)!.id
      await sharedCaller(eraser).create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpenseInput({
          title: 'Shared bill',
          amount: 1000,
          payer: lpE,
          paidFor: [lpE, lpS],
        }) as never,
      })
      expect(
        (await getGroupBalances(pairGroupId))[survivorPairParticipant]?.total,
      ).toBe(-500)
      expect(
        await getGroupBalances(pairGroupId, undefined, undefined, {
          includeSharedExpenses: false,
        }),
      ).toEqual({})

      await prisma.accountDeletionRequest.create({
        data: {
          accountId: eraser,
          emailSnapshot: emails[eraser]!,
          displayNameSnapshot: names[eraser]!,
          keepDisplayName: false,
          settleBalances,
          executeAt: new Date(0),
          status: 'PENDING',
        },
      })
      await expect(
        executeAccountDeletion(eraser, null, new Date()),
      ).resolves.toEqual({ executed: true })

      // Erasing a shared participant releases obligations that involved that
      // account. Leave settlement must not turn derived shared projections
      // into native settlement rows, or the surviving friend would inherit a
      // phantom/inverted native balance once the projection vanishes.
      await expect(
        prisma.expense.count({ where: { ledgerId: pairLedgerId } }),
      ).resolves.toBe(0)
      const after = await getGroupBalances(pairGroupId)
      expect(after[survivorPairParticipant]?.total ?? 0).toBe(0)
      expect(Object.values(after).every((balance) => balance.total === 0)).toBe(
        true,
      )
    },
  )

  it('blocks deletion only for nonzero pair obligations and keeps scheduled deletion + draft unstuck', async () => {
    const h = `acct-shared-dh-${runId}`
    const i = `acct-shared-di-${runId}`
    const j = `acct-shared-dj-${runId}`
    await createTestAccounts([
      { id: h, name: 'Hank Del' },
      { id: i, name: 'Iris Del' },
      { id: j, name: 'Jude Del' },
    ])
    const hiGroupId = await makeFriendLedger(h, i)
    const hjGroupId = await makeFriendLedger(h, j)
    const ijGroupId = await makeFriendLedger(i, j)

    const draft = await startDraftTracked(h, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [i, j],
    })
    const lpH = draft.participants.find((p) => p.accountId === h)!.id
    const lpI = draft.participants.find((p) => p.accountId === i)!.id
    const lpJ = draft.participants.find((p) => p.accountId === j)!.id
    await sharedCaller(h).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: canonicalExpenseInput({
        title: 'J pays for H and I',
        amount: 3000,
        payer: lpJ,
        paidFor: [lpH, lpI],
      }) as never,
    })

    // A draft does not block scheduling a zero-obligation pair ledger.
    const pendingDraft = await startDraftTracked(h, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [i],
    })
    const pendingLpH = pendingDraft.participants.find(
      (p) => p.accountId === h,
    )!.id
    const pendingLpI = pendingDraft.participants.find(
      (p) => p.accountId === i,
    )!.id

    const scheduled = await groupsCaller(h).delete({ groupId: hiGroupId })
    expect(scheduled.scheduledDeletionAt).toBeInstanceOf(Date)

    // Nonzero obligation pairs remain blocked.
    await expect(
      groupsCaller(h).delete({ groupId: hjGroupId }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    await expect(
      groupsCaller(i).delete({ groupId: ijGroupId }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })

    // A create that would introduce an obligation on the scheduled pair
    // rejects and rolls back, leaving both the draft and cancellation usable.
    await expect(
      sharedCaller(h).create({
        sharedExpenseId: pendingDraft.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpenseInput({
          title: 'Would add obligation',
          amount: 1000,
          payer: pendingLpI,
          paidFor: [pendingLpH, pendingLpI],
        }) as never,
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    const draftAfter = await sharedCaller(h).get({
      sharedExpenseId: pendingDraft.id,
    })
    expect(draftAfter.sharedExpense.isDraft).toBe(true)
    await expect(
      sharedCaller(h).deleteDraft({ sharedExpenseId: pendingDraft.id }),
    ).resolves.toEqual({})
    await expect(
      groupsCaller(h).cancelDeletion({ groupId: hiGroupId }),
    ).resolves.toEqual({ cancelled: true })
  })

  it('rejects archived and pending-deletion pair ledgers while projecting mixed-currency obligations', async () => {
    const k = `acct-shared-vk-${runId}`
    const l = `acct-shared-vl-${runId}`
    const m = `acct-shared-vm-${runId}`
    await createTestAccounts([
      { id: k, name: 'Kai Valid' },
      { id: l, name: 'Lee Valid' },
      { id: m, name: 'Max Valid' },
    ])
    await makeFriendLedger(k, l)
    await makeFriendLedger(k, m)
    const lmGroupId = await makeFriendLedger(l, m)
    const lmGroup = await friendGroupBetween(l, m)
    const lmLedgerId = lmGroup!.ledgerId

    const draft = await startDraftTracked(k, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [l, m],
    })
    const lpL = draft.participants.find((p) => p.accountId === l)!.id
    const lpM = draft.participants.find((p) => p.accountId === m)!.id
    const expense = () =>
      canonicalExpenseInput({
        title: 'L pays for L and M',
        amount: 1000,
        payer: lpL,
        paidFor: [lpL, lpM],
      }) as never

    await prisma.group.update({
      where: { id: lmGroupId },
      data: { archived: true },
    })
    await expect(
      sharedCaller(k).create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: expense(),
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    await prisma.group.update({
      where: { id: lmGroupId },
      data: { archived: false },
    })

    await prisma.group.update({
      where: { id: lmGroupId },
      data: {
        scheduledDeletionAt: new Date(Date.now() + 86_400_000),
        deletionRequestedAt: new Date(),
        deletionRequestedById: k,
      },
    })
    await expect(
      sharedCaller(k).create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: expense(),
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    await prisma.group.update({
      where: { id: lmGroupId },
      data: {
        scheduledDeletionAt: null,
        deletionRequestedAt: null,
        deletionRequestedById: null,
      },
    })

    await prisma.ledger.update({
      where: { id: lmLedgerId },
      data: { currency: '€', currencyCode: 'EUR' },
    })
    await expect(
      sharedCaller(k).create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: expense(),
        manualRates: [
          {
            destination: { currency: '€', currencyCode: 'EUR' },
            rate: 0.9,
          },
        ],
      }),
    ).resolves.toEqual({ expenseId: draft.id, version: 1 })
    const lmParticipants = participantMap(lmGroup!)
    expect(await getGroupBalances(lmGroupId)).toMatchObject({
      [lmParticipants.get(l)!]: { total: 450 },
      [lmParticipants.get(m)!]: { total: -450 },
    })
    const mixedDetail = await sharedCaller(k).get({
      sharedExpenseId: draft.id,
    })
    expect(mixedDetail.sharedExpense.fxSnapshots).toEqual([
      expect.objectContaining({
        from: { currency: '$', currencyCode: 'USD' },
        to: { currency: '€', currencyCode: 'EUR' },
        rate: 0.9,
        source: 'CUSTOM',
      }),
    ])
    await expect(
      sharedCaller(k).delete({ sharedExpenseId: draft.id }),
    ).resolves.toEqual({})
  })

  it('blocks unguarded currency updates, allows explicit friend swaps and safe zero-obligation retags', async () => {
    const n = `acct-shared-cn-${runId}`
    const o = `acct-shared-co-${runId}`
    const p = `acct-shared-cp-${runId}`
    await createTestAccounts([
      { id: n, name: 'Nina Currency' },
      { id: o, name: 'Omar Currency' },
      { id: p, name: 'Pia Currency' },
    ])
    const noGroupId = await makeFriendLedger(n, o)
    const npGroupId = await makeFriendLedger(n, p)
    const noGroup = await friendGroupBetween(n, o)
    const npGroup = await friendGroupBetween(n, p)
    const draft = await startDraftTracked(n, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [o, p],
    })
    const lpN = draft.participants.find((p) => p.accountId === n)!.id
    const lpO = draft.participants.find((p) => p.accountId === o)!.id
    await sharedCaller(n).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: canonicalExpenseInput({
        title: 'N pays for N and O',
        amount: 1000,
        payer: lpN,
        paidFor: [lpN, lpO],
      }) as never,
    })

    // Active shared obligations still reject an unguarded settings retag.
    await expect(
      groupsCaller(n).update({
        groupId: noGroupId,
        groupFormValues: {
          name: noGroup!.name,
          currency: '€',
          currencyCode: 'EUR',
          participants: [{ name: 'Nina Currency' }],
        },
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })

    // Swap is the explicit redenomination path: the shared projection moves
    // from 500 USD to 400 EUR at the chosen rate.
    await expect(
      groupsCaller(n).swapExecute({
        groupId: noGroupId,
        targetCurrencyCode: 'EUR',
        modes: {
          'USD|EUR': { mode: 'fixed', date: '2026-12-20', override: 0.8 },
        },
      }),
    ).resolves.toEqual({
      updated: 0,
      newCode: 'EUR',
      seriesTemplatesConverted: 0,
    })
    const noParticipants = participantMap(noGroup!)
    const noBalances = await getGroupBalances(noGroupId)
    expect(noBalances[noParticipants.get(n)!]?.total).toBe(400)
    expect(noBalances[noParticipants.get(o)!]?.total).toBe(-400)

    // N-P carries zero obligation (P only participates): no projection exists
    // to convert, so update and swap can retag safely.
    await expect(
      groupsCaller(n).update({
        groupId: npGroupId,
        groupFormValues: {
          name: npGroup!.name,
          currency: '€',
          currencyCode: 'EUR',
          participants: [{ name: 'Nina Currency' }],
        },
      }),
    ).resolves.toBeUndefined()
    await expect(
      groupsCaller(n).swapExecute({
        groupId: npGroupId,
        targetCurrencyCode: 'GBP',
        modes: {},
      }),
    ).resolves.toEqual({
      updated: 0,
      newCode: 'GBP',
      seriesTemplatesConverted: 0,
    })

    // A draft shared expense alone has no obligations to redenominate.
    const d1 = `acct-shared-cd1-${runId}`
    const d2 = `acct-shared-cd2-${runId}`
    await createTestAccounts([
      { id: d1, name: 'Dana Draft' },
      { id: d2, name: 'Drew Draft' },
    ])
    const draftGroupId = await makeFriendLedger(d1, d2)
    const draftGroup = await friendGroupBetween(d1, d2)
    const onlyDraft = await startDraftTracked(d1, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [d2],
    })
    expect(onlyDraft.participants).toHaveLength(2)
    await expect(
      groupsCaller(d1).update({
        groupId: draftGroupId,
        groupFormValues: {
          name: draftGroup!.name,
          currency: '€',
          currencyCode: 'EUR',
          participants: [{ name: 'Dana Draft' }],
        },
      }),
    ).resolves.toBeUndefined()

    const ledger = await prisma.ledger.findUniqueOrThrow({
      where: { id: noGroup!.ledgerId },
    })
    expect(ledger).toMatchObject({ currency: '€', currencyCode: 'EUR' })
    const npLedger = await prisma.ledger.findUniqueOrThrow({
      where: { id: npGroup!.ledgerId },
    })
    expect(npLedger).toMatchObject({ currency: '£', currencyCode: 'GBP' })
    const draftLedger = await prisma.ledger.findUniqueOrThrow({
      where: { id: draftGroup!.ledgerId },
    })
    expect(draftLedger).toMatchObject({ currency: '€', currencyCode: 'EUR' })
  })

  it('rejects attaching an existing document from another ledger on shared update', async () => {
    const q = `acct-shared-dq-${runId}`
    const r = `acct-shared-dr-${runId}`
    await createTestAccounts([
      { id: q, name: 'Quinn Doc' },
      { id: r, name: 'Riley Doc' },
    ])
    await makeFriendLedger(q, r)
    const draft = await startDraftTracked(q, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [r],
    })
    const lpQ = draft.participants.find((p) => p.accountId === q)!.id
    const lpR = draft.participants.find((p) => p.accountId === r)!.id
    const created = await sharedCaller(q).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: canonicalExpenseInput({
        title: 'Original title',
        amount: 1000,
        payer: lpQ,
        paidFor: [lpQ, lpR],
      }) as never,
    })

    const victimLedgerId = `ledger-shared-victim-${runId}`
    trackedLedgerIds.add(victimLedgerId)
    await prisma.ledger.create({
      data: { id: victimLedgerId, currency: '$', currencyCode: 'USD' },
    })
    const victimDocumentId = `doc-shared-victim-${runId}`
    await prisma.expenseDocument.create({
      data: {
        id: victimDocumentId,
        url: 'https://example.com/victim.png',
        fileName: 'victim.png',
        ledgerId: victimLedgerId,
      },
    })

    await expect(
      sharedCaller(q).update({
        sharedExpenseId: draft.id,
        expenseId: created.expenseId,
        expectedVersion: 1,
        expense: {
          ...canonicalExpenseInput({
            title: 'Hijacked document',
            amount: 1000,
            payer: lpQ,
            paidFor: [lpQ, lpR],
          }),
          documents: [
            {
              id: victimDocumentId,
              url: 'https://example.com/victim.png',
              fileName: 'victim.png',
            },
          ],
        } as never,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    const victim = await prisma.expenseDocument.findUniqueOrThrow({
      where: { id: victimDocumentId },
    })
    expect(victim).toMatchObject({
      ledgerId: victimLedgerId,
      expenseId: null,
      fileName: 'victim.png',
      url: 'https://example.com/victim.png',
    })
    const unchanged = await sharedCaller(q).get({
      sharedExpenseId: draft.id,
    })
    expect(unchanged.sharedExpense.expense).toMatchObject({
      version: 1,
      title: 'Original title',
      documents: [],
    })
  })

  it('includes derived shared projections in friend-ledger report balances only', async () => {
    const s = `acct-shared-rs-${runId}`
    const t = `acct-shared-rt-${runId}`
    await createTestAccounts([
      { id: s, name: 'Sam Report' },
      { id: t, name: 'Tess Report' },
    ])
    const stGroupId = await makeFriendLedger(s, t)
    const stGroup = await friendGroupBetween(s, t)
    const stParticipants = participantMap(stGroup!)
    const lpS = stParticipants.get(s)!
    const lpT = stParticipants.get(t)!

    await groupsCaller(s).expenses.create({
      requestId: crypto.randomUUID(),
      groupId: stGroupId,
      expense: {
        ...canonicalExpenseInput({
          title: 'Native dinner',
          amount: 3000,
          payer: lpS,
          paidFor: [lpS, lpT],
        }),
        expenseDate: new Date('2026-07-10T10:00:00.000Z').toISOString(),
      } as never,
    })

    const draft = await startDraftTracked(s, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [t],
    })
    const sharedLpS = draft.participants.find((p) => p.accountId === s)!.id
    const sharedLpT = draft.participants.find((p) => p.accountId === t)!.id
    await sharedCaller(s).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: {
        ...canonicalExpenseInput({
          title: 'Shared lunch',
          amount: 2000,
          payer: sharedLpT,
          paidFor: [sharedLpS, sharedLpT],
        }),
        expenseDate: new Date('2026-07-15T10:00:00.000Z').toISOString(),
      } as never,
    })

    const from = new Date('2026-07-01T00:00:00.000Z')
    const to = new Date('2026-07-31T00:00:00.000Z')
    const data = await loadExpenseReportData({ groupId: stGroupId, from, to })
    expect(data).not.toBeNull()
    expect(data!.rows).toHaveLength(1)
    expect(data!.balanceAdjustments).toHaveLength(1)
    const model = buildExpenseReport({
      groupName: data!.group.groupName,
      currencyCode: data!.group.currencyCode,
      currencySymbol: data!.group.currencySymbol,
      currencyDecimalDigits: data!.group.currencyDecimalDigits,
      from,
      to,
      rows: data!.rows,
      participants: data!.participants,
      balanceAdjustments: data!.balanceAdjustments,
    })

    const groupBalances = await getGroupBalances(stGroupId)
    expect(model.participants.find((p) => p.id === lpS)?.balanceAsOf).toBe(500)
    expect(model.participants.find((p) => p.id === lpT)?.balanceAsOf).toBe(-500)
    expect(model.participants.find((p) => p.id === lpS)?.balanceAsOf).toBe(
      groupBalances[lpS]?.total,
    )
    expect(model.participants.find((p) => p.id === lpT)?.balanceAsOf).toBe(
      groupBalances[lpT]?.total,
    )
    expect(model.suggestedSettlements).toEqual([
      { from: lpT, to: lpS, amount: 500 },
    ])
    expect(model.period).toMatchObject({ total: 3000, expenseCount: 1 })
    expect(model.expenses.map((expense) => expense.title)).toEqual([
      'Native dinner',
    ])
    expect(model.recordedSettlements).toEqual([])
  })

  it('reconciles a concurrently created missing pair ledger without surfacing a unique race', async () => {
    const u = `acct-shared-cu-${runId}`
    const x = `acct-shared-cx-${runId}`
    const v = `acct-shared-cv-${runId}`
    const w = `acct-shared-cw-${runId}`
    await createTestAccounts([
      { id: u, name: 'Uma Concurrent' },
      { id: x, name: 'Xavi Concurrent' },
      { id: v, name: 'Vera Concurrent' },
      { id: w, name: 'Walt Concurrent' },
    ])
    await makeFriendLedger(u, v)
    await makeFriendLedger(u, w)
    await makeFriendLedger(x, v)
    await makeFriendLedger(x, w)
    // No V-W ledger exists yet: both concurrent creates race to reconcile it.
    const draftU = await startDraftTracked(u, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [v, w],
    })
    const draftX = await startDraftTracked(x, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [v, w],
    })
    const lpVU = draftU.participants.find((p) => p.accountId === v)!.id
    const lpWU = draftU.participants.find((p) => p.accountId === w)!.id
    const lpVX = draftX.participants.find((p) => p.accountId === v)!.id
    const lpWX = draftX.participants.find((p) => p.accountId === w)!.id

    const [first, second] = await Promise.all([
      sharedCaller(u).create({
        sharedExpenseId: draftU.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpenseInput({
          title: 'Concurrent one',
          amount: 1000,
          payer: lpVU,
          paidFor: [lpVU, lpWU],
        }) as never,
      }),
      sharedCaller(x).create({
        sharedExpenseId: draftX.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpenseInput({
          title: 'Concurrent two',
          amount: 1000,
          payer: lpVX,
          paidFor: [lpVX, lpWX],
        }) as never,
      }),
    ])
    expect(first.expenseId).not.toBe(second.expenseId)

    const vwGroup = await friendGroupBetween(v, w)
    expect(vwGroup).not.toBeNull()
    trackedGroupIds.add(vwGroup!.id)
    trackedLedgerIds.add(vwGroup!.ledgerId)
    const vwParticipants = participantMap(vwGroup!)
    const balances = await getGroupBalances(vwGroup!.id)
    expect(balances[vwParticipants.get(v)!]?.total).toBe(1000)
    expect(balances[vwParticipants.get(w)!]?.total).toBe(-1000)
    await expect(
      prisma.group.count({
        where: { groupType: 'FRIEND', friendPairKey: pairKey(v, w) },
      }),
    ).resolves.toBe(1)
  })

  it('uses the shared expense id as the canonical expense id so preview rounding matches stored balances', async () => {
    const p = `acct-shared-ep-${runId}`
    const q = `acct-shared-eq-${runId}`
    const r = `acct-shared-er-${runId}`
    await createTestAccounts([
      { id: p, name: 'Pia Parity' },
      { id: q, name: 'Quin Parity' },
      { id: r, name: 'Rae Parity' },
    ])
    const pqGroupId = await makeFriendLedger(p, q)
    const prGroupId = await makeFriendLedger(p, r)
    const draft = await startDraftTracked(p, {
      requestId: crypto.randomUUID(),
      friendAccountIds: [q, r],
    })
    const lpP = draft.participants.find((part) => part.accountId === p)!.id
    const lpQ = draft.participants.find((part) => part.accountId === q)!.id
    const lpR = draft.participants.find((part) => part.accountId === r)!.id

    // $1.00 split three ways: one cent remainder is tie-broken by the expense
    // id seed. The live preview uses the shared expense id as that seed.
    const items = [
      {
        id: 'item-shared-parity',
        title: 'Uneven snack',
        unitPrice: 100,
        quantity: 1000,
        amount: 100,
        splitMode: 'EVENLY' as const,
        paidFor: [
          { participant: lpP, shares: 1 },
          { participant: lpQ, shares: 1 },
          { participant: lpR, shares: 1 },
        ],
      },
    ]
    const preview = computePaidForFromItems(
      items,
      [lpP, lpQ, lpR],
      100,
      undefined,
      draft.id,
    )
    const previewShares = new Map(
      preview.paidFor.map((row) => [row.participant, row.shares]),
    )

    const created = await sharedCaller(p).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: {
        title: 'Uneven snack',
        amount: 100,
        paidByList: [{ participant: lpP, shares: 100 }],
        paidBySplitMode: 'BY_AMOUNT',
        isMultiPayer: false,
        paidFor: [{ participant: lpP, shares: 1 }],
        category: 'general',
        splitMode: 'ITEMIZED',
        expenseDate: new Date('2026-07-15T10:00:00.000Z').toISOString(),
        expenseTimeZone: 'UTC',
        documents: [],
        recurrenceRule: 'NONE',
        items,
      } as never,
    })
    expect(created).toEqual({ expenseId: draft.id, version: 1 })

    const stored = await sharedCaller(p).get({
      sharedExpenseId: draft.id,
    })
    expect(stored.sharedExpense.id).toBe(draft.id)
    expect(stored.sharedExpense.expense?.id).toBe(draft.id)
    const storedPaidFor = new Map(
      stored.sharedExpense.expense!.paidFor.map((row) => [
        row.ledgerParticipantId,
        row.shares,
      ]),
    )
    expect(Object.fromEntries(storedPaidFor)).toEqual(
      Object.fromEntries(previewShares),
    )

    const previewObligations = getExpenseObligations({
      id: draft.id,
      amount: 100,
      splitMode: 'ITEMIZED',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ participant: { id: lpP }, shares: 100 }],
      paidFor: preview.paidFor.map((row) => ({
        participant: { id: row.participant },
        shares: row.shares,
      })),
      items: items.map((item) => ({
        amount: item.amount,
        splitMode: item.splitMode,
        paidFor: item.paidFor.map((row) => ({
          participant: row.participant,
          shares: row.shares,
        })),
      })),
      itemizedRemainder: null,
    })
    const qOwes = previewObligations.find(
      (leg) => leg.from === lpQ && leg.to === lpP,
    )!.amount
    const rOwes = previewObligations.find(
      (leg) => leg.from === lpR && leg.to === lpP,
    )!.amount
    const pqGroup = await friendGroupBetween(p, q)
    const prGroup = await friendGroupBetween(p, r)
    const pqParticipants = participantMap(pqGroup!)
    const prParticipants = participantMap(prGroup!)
    expect(await getGroupBalances(pqGroupId)).toMatchObject({
      [pqParticipants.get(p)!]: { total: qOwes },
      [pqParticipants.get(q)!]: { total: -qOwes },
    })
    expect(await getGroupBalances(prGroupId)).toMatchObject({
      [prParticipants.get(p)!]: { total: rOwes },
      [prParticipants.get(r)!]: { total: -rOwes },
    })
  })

  it.skipIf(!maxioReachable)(
    'preserves staged tmp uploads on rollback and updates existing same-ledger documents',
    async () => {
      const u1 = `acct-shared-s3u-${runId}`
      const u2 = `acct-shared-s3v-${runId}`
      await createTestAccounts([
        { id: u1, name: 'Uma Upload' },
        { id: u2, name: 'Vic Upload' },
      ])
      await makeFriendLedger(u1, u2)
      const draft = await startDraftTracked(u1, {
        requestId: crypto.randomUUID(),
        friendAccountIds: [u2],
      })
      const lpU1 = draft.participants.find((p) => p.accountId === u1)!.id
      const lpU2 = draft.participants.find((p) => p.accountId === u2)!.id
      const created = await sharedCaller(u1).create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpenseInput({
          title: 'Receipts',
          amount: 1000,
          payer: lpU1,
          paidFor: [lpU1, lpU2],
        }) as never,
      })
      const docId = `doc-shared-s3-${runId}`
      const uploadA = await uploadTmpDocument({
        ledgerId: draft.ledgerId,
        accountId: u1,
        fileName: 'a.jpg',
        content: 'content-a',
      })
      const updateWithDocuments = (
        expectedVersion: number,
        documents: Array<{
          id: string
          url: string
          fileName: string
          contentType: string
        }>,
      ) =>
        sharedCaller(u1).update({
          sharedExpenseId: draft.id,
          expenseId: created.expenseId,
          expectedVersion,
          expense: {
            ...canonicalExpenseInput({
              title: 'Receipts',
              amount: 1000,
              payer: lpU1,
              paidFor: [lpU1, lpU2],
            }),
            documents,
          } as never,
        })

      // Version conflict after promotion must preserve the staged tmp source
      // and remove the newly copied permanent object.
      await expect(
        updateWithDocuments(99, [
          {
            id: docId,
            url: uploadA.fileUrl,
            fileName: 'a.jpg',
            contentType: 'image/jpeg',
          },
        ]),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(await objectExists(uploadA.key)).toBe(true)
      expect(await objectExists(uploadA.permanentKey)).toBe(false)
      expect(
        await prisma.expenseDocument.findUnique({ where: { id: docId } }),
      ).toBeNull()

      // Retrying the same upload succeeds, promotes, and deletes the tmp source.
      await expect(
        updateWithDocuments(1, [
          {
            id: docId,
            url: uploadA.fileUrl,
            fileName: 'a.jpg',
            contentType: 'image/jpeg',
          },
        ]),
      ).resolves.toEqual({ expenseId: created.expenseId, version: 2 })
      expect(await objectExists(uploadA.key)).toBe(false)
      expect(await objectExists(uploadA.permanentKey)).toBe(true)
      const firstDocument = await prisma.expenseDocument.findUniqueOrThrow({
        where: { id: docId },
      })
      expect(firstDocument).toMatchObject({
        ledgerId: draft.ledgerId,
        expenseId: created.expenseId,
        url: uploadA.permanentUrl,
        fileName: 'a.jpg',
      })

      // Replacing an existing same-ledger document: conflict keeps the old
      // row/object and the new tmp source, then retry updates the row in place
      // and cleans up both the old permanent object and new tmp source.
      const uploadB = await uploadTmpDocument({
        ledgerId: draft.ledgerId,
        accountId: u1,
        fileName: 'b.jpg',
        content: 'content-b',
      })
      await expect(
        updateWithDocuments(99, [
          {
            id: docId,
            url: uploadB.fileUrl,
            fileName: 'b.jpg',
            contentType: 'image/jpeg',
          },
        ]),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(await objectExists(uploadB.key)).toBe(true)
      expect(await objectExists(uploadB.permanentKey)).toBe(false)
      expect(await objectExists(uploadA.permanentKey)).toBe(true)
      expect(
        (
          await prisma.expenseDocument.findUniqueOrThrow({
            where: { id: docId },
          })
        ).url,
      ).toBe(uploadA.permanentUrl)

      await expect(
        updateWithDocuments(2, [
          {
            id: docId,
            url: uploadB.fileUrl,
            fileName: 'b.jpg',
            contentType: 'image/jpeg',
          },
        ]),
      ).resolves.toEqual({ expenseId: created.expenseId, version: 3 })
      expect(await objectExists(uploadB.key)).toBe(false)
      expect(await objectExists(uploadB.permanentKey)).toBe(true)
      expect(await objectExists(uploadA.permanentKey)).toBe(false)
      expect(
        await prisma.expenseDocument.findUniqueOrThrow({
          where: { id: docId },
        }),
      ).toMatchObject({
        ledgerId: draft.ledgerId,
        expenseId: created.expenseId,
        url: uploadB.permanentUrl,
        fileName: 'b.jpg',
      })

      // A detached same-ledger row with an incoming id is attached and updated
      // instead of silently dropping the newly promoted object.
      const detachedDocId = `doc-shared-s3-detached-${runId}`
      await prisma.expenseDocument.create({
        data: {
          id: detachedDocId,
          url: uploadB.permanentUrl,
          fileName: 'b.jpg',
          ledgerId: draft.ledgerId,
          expenseId: null,
        },
      })
      const uploadC = await uploadTmpDocument({
        ledgerId: draft.ledgerId,
        accountId: u1,
        fileName: 'c.jpg',
        content: 'content-c',
      })
      await expect(
        updateWithDocuments(3, [
          {
            id: docId,
            url: uploadB.permanentUrl,
            fileName: 'b.jpg',
            contentType: 'image/jpeg',
          },
          {
            id: detachedDocId,
            url: uploadC.fileUrl,
            fileName: 'c.jpg',
            contentType: 'image/jpeg',
          },
        ]),
      ).resolves.toEqual({ expenseId: created.expenseId, version: 4 })
      expect(await objectExists(uploadC.key)).toBe(false)
      expect(await objectExists(uploadC.permanentKey)).toBe(true)
      expect(await objectExists(uploadB.permanentKey)).toBe(true)
      expect(
        await prisma.expenseDocument.findUniqueOrThrow({
          where: { id: detachedDocId },
        }),
      ).toMatchObject({
        ledgerId: draft.ledgerId,
        expenseId: created.expenseId,
        url: uploadC.permanentUrl,
        fileName: 'c.jpg',
      })

      // Removing documents still deletes their permanent objects post-commit.
      await expect(updateWithDocuments(4, [])).resolves.toEqual({
        expenseId: created.expenseId,
        version: 5,
      })
      expect(await objectExists(uploadB.permanentKey)).toBe(false)
      expect(await objectExists(uploadC.permanentKey)).toBe(false)
      await expect(
        prisma.expenseDocument.findMany({
          where: { ledgerId: draft.ledgerId },
        }),
      ).resolves.toEqual([])

      await sharedCaller(u1).delete({ sharedExpenseId: draft.id })
    },
  )

  it('lists pending email/link friends and starts mixed-currency pending drafts', async () => {
    const caller = `acct-shared-pf-${runId}`
    const activeFriend = `acct-shared-pfa-${runId}`
    await createTestAccounts([
      { id: caller, name: 'Pending Caller' },
      { id: activeFriend, name: 'Active Friend' },
    ])
    const activeGroupId = await makeFriendLedger(caller, activeFriend, 'USD')

    const emailResult = await createFriendLedger({
      callerAccountId: caller,
      peer: {
        email: `pending-email-${runId}@test.example`,
        temporaryName: 'Pending Vera',
      },
      currency: '£',
      currencyCode: 'GBP',
    })
    expect(emailResult.existed).toBe(false)
    await trackFriendGroup(emailResult.groupId)

    const linkResult = await createFriendLedger({
      callerAccountId: caller,
      peer: { link: true },
      currency: '$',
      currencyCode: 'USD',
    })
    expect(linkResult.existed).toBe(false)
    await trackFriendGroup(linkResult.groupId)
    const linkToken = 'token' in linkResult ? linkResult.token : undefined
    expect(linkToken).toBeTruthy()

    const expiredResult = await createFriendLedger({
      callerAccountId: caller,
      peer: { link: true, temporaryName: 'Expired Friend' },
      currency: '$',
      currencyCode: 'USD',
    })
    await trackFriendGroup(expiredResult.groupId)
    await prisma.groupInvitation.updateMany({
      where: {
        groupId: expiredResult.groupId,
        status: GroupInvitationStatus.PENDING,
      },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    })

    const revokedResult = await createFriendLedger({
      callerAccountId: caller,
      peer: {
        email: `revoked-email-${runId}@test.example`,
        temporaryName: 'Revoked Friend',
      },
      currency: '$',
      currencyCode: 'USD',
    })
    await trackFriendGroup(revokedResult.groupId)
    await prisma.groupInvitation.updateMany({
      where: {
        groupId: revokedResult.groupId,
        status: GroupInvitationStatus.PENDING,
      },
      data: { status: GroupInvitationStatus.REVOKED, revokedAt: new Date() },
    })

    const choices = await sharedCaller(caller).friends()
    const byGroup = new Map(
      choices.friends.map((friend) => [friend.friendGroupId, friend]),
    )
    expect(byGroup.get(activeGroupId)).toMatchObject({
      accountId: activeFriend,
      name: names[activeFriend],
      image: null,
      currency: '$',
      currencyCode: 'USD',
      pending: false,
    })
    expect(byGroup.get(emailResult.groupId)).toMatchObject({
      accountId: null,
      name: 'Pending Vera',
      image: null,
      currency: '£',
      currencyCode: 'GBP',
      pending: true,
    })
    const linkChoice = byGroup.get(linkResult.groupId)
    expect(linkChoice).toMatchObject({
      accountId: null,
      name: 'Pending invite',
      image: null,
      currency: '$',
      currencyCode: 'USD',
      pending: true,
    })
    expect(JSON.stringify(linkChoice)).not.toContain(linkToken!.slice(0, 8))
    expect(byGroup.has(expiredResult.groupId)).toBe(false)
    expect(byGroup.has(revokedResult.groupId)).toBe(false)

    await expect(
      sharedCaller(caller).startDraft({
        requestId: crypto.randomUUID(),
        friendGroupIds: [expiredResult.groupId],
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    await expect(
      sharedCaller(caller).startDraft({
        requestId: crypto.randomUUID(),
        friendGroupIds: [revokedResult.groupId],
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    await expect(
      sharedCaller(caller).startDraft({
        requestId: crypto.randomUUID(),
        friendGroupIds: [`missing-group-${runId}`],
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(
      sharedCaller(caller).startDraft({
        requestId: crypto.randomUUID(),
        friendGroupIds: [activeGroupId, activeGroupId],
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // Mixed currencies use the first selected ledger when no currency is given.
    const fallbackDraft = await startDraftTracked(caller, {
      requestId: crypto.randomUUID(),
      friendGroupIds: [emailResult.groupId, activeGroupId],
    })
    expect(fallbackDraft.currency).toBe('£')
    expect(fallbackDraft.currencyCode).toBe('GBP')
    expect(
      fallbackDraft.participants.find(
        (participant) => participant.accountId === caller,
      ),
    ).toMatchObject({ pending: false })
    const pendingParticipant = fallbackDraft.participants.find(
      (participant) => participant.pending,
    )!
    expect(pendingParticipant).toMatchObject({
      accountId: null,
      name: 'Pending Vera',
      image: null,
      pending: true,
    })
    expect(
      fallbackDraft.participants.find(
        (participant) => participant.accountId === activeFriend,
      ),
    ).toMatchObject({ name: 'Active Friend', pending: false })

    const storedPending =
      await prisma.sharedExpenseParticipant.findFirstOrThrow({
        where: {
          sharedExpenseId: fallbackDraft.id,
          ledgerParticipantId: pendingParticipant.id,
        },
        include: { ledgerParticipant: true },
      })
    expect(storedPending.accountId).toBeNull()
    expect(storedPending.pendingFriendGroupId).toBe(emailResult.groupId)
    expect(storedPending.removedAt).toBeNull()
    expect(storedPending.ledgerParticipant.displayName).toBe('Pending Vera')
    const draftDetails = await sharedCaller(caller).get({
      sharedExpenseId: fallbackDraft.id,
    })
    expect(draftDetails.sharedExpense.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: pendingParticipant.id,
          accountId: null,
          name: 'Pending Vera',
          pending: true,
          removed: false,
        }),
      ]),
    )

    // An explicit currencyCode selects the matching selected friend ledger.
    const codeDraft = await startDraftTracked(caller, {
      requestId: crypto.randomUUID(),
      friendGroupIds: [emailResult.groupId, linkResult.groupId],
      currencyCode: 'USD',
    })
    expect(codeDraft.currency).toBe('$')
    expect(codeDraft.currencyCode).toBe('USD')
    const storedLinkPending =
      await prisma.sharedExpenseParticipant.findFirstOrThrow({
        where: {
          sharedExpenseId: codeDraft.id,
          pendingFriendGroupId: linkResult.groupId,
        },
      })
    const pendingLinkParticipant = codeDraft.participants.find(
      (participant) => participant.id === storedLinkPending.ledgerParticipantId,
    )!
    expect(pendingLinkParticipant).toMatchObject({
      accountId: null,
      name: 'Pending invite',
      pending: true,
    })

    await sharedCaller(caller).deleteDraft({
      sharedExpenseId: fallbackDraft.id,
    })
    await sharedCaller(caller).deleteDraft({ sharedExpenseId: codeDraft.id })
  })

  it('keeps unlabeled pending email addresses private outside the inviter picker', async () => {
    const inviter = `acct-shared-ul-i-${runId}`
    const active = `acct-shared-ul-a-${runId}`
    await createTestAccounts([
      { id: inviter, name: 'Unlabeled Inviter' },
      { id: active, name: 'Unlabeled Active' },
    ])
    const activeGroupId = await makeFriendLedger(inviter, active, 'USD')
    const pendingEmail = `unlabeled-pending-${runId}@test.example`
    const pendingResult = await createFriendLedger({
      callerAccountId: inviter,
      peer: { email: pendingEmail, temporaryName: null },
      currency: '$',
      currencyCode: 'USD',
    })
    expect(pendingResult.existed).toBe(false)
    await trackFriendGroup(pendingResult.groupId)

    // The authorized inviter picker can still distinguish the unlabeled email.
    const picker = await sharedCaller(inviter).friends()
    expect(
      picker.friends.find(
        (friend) => friend.friendGroupId === pendingResult.groupId,
      ),
    ).toMatchObject({
      accountId: null,
      name: pendingEmail,
      pending: true,
    })

    const draft = await startDraftTracked(inviter, {
      requestId: crypto.randomUUID(),
      friendGroupIds: [activeGroupId, pendingResult.groupId],
    })
    const lpInviter = draft.participants.find(
      (participant) => participant.accountId === inviter,
    )!.id
    const lpActive = draft.participants.find(
      (participant) => participant.accountId === active,
    )!.id
    const lpPending = draft.participants.find(
      (participant) => participant.pending,
    )!
    expect(lpPending).toMatchObject({
      accountId: null,
      name: 'Pending invite',
      pending: true,
    })
    expect(JSON.stringify(draft)).not.toContain(pendingEmail)
    const storedPending = await prisma.ledgerParticipant.findUniqueOrThrow({
      where: { id: lpPending.id },
      select: { displayName: true },
    })
    expect(storedPending.displayName).toBe('Pending invite')

    await expect(
      sharedCaller(inviter).create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpenseInput({
          title: 'Unlabeled pending dinner',
          amount: 3000,
          payer: lpInviter,
          paidFor: [lpInviter, lpActive, lpPending.id],
        }) as never,
      }),
    ).resolves.toEqual({ expenseId: draft.id, version: 1 })

    const inviterDetail = await sharedCaller(inviter).get({
      sharedExpenseId: draft.id,
    })
    expect(
      inviterDetail.sharedExpense.participants.find(
        (participant) => participant.id === lpPending.id,
      ),
    ).toMatchObject({
      name: 'Pending invite',
      pending: true,
      pendingFriendGroupId: pendingResult.groupId,
    })
    expect(JSON.stringify(inviterDetail)).not.toContain(pendingEmail)

    const activeDetail = await sharedCaller(active).get({
      sharedExpenseId: draft.id,
    })
    expect(
      activeDetail.sharedExpense.participants.find(
        (participant) => participant.id === lpPending.id,
      ),
    ).toMatchObject({
      name: 'Pending invite',
      pending: true,
      pendingFriendGroupId: null,
    })
    expect(JSON.stringify(activeDetail)).not.toContain(pendingEmail)

    const activeList = await sharedCaller(active).list({
      query: 'Unlabeled pending dinner',
    })
    expect(activeList.sharedExpenses).toHaveLength(1)
    expect(
      activeList.sharedExpenses[0]!.participants.find(
        (participant) => participant.id === lpPending.id,
      ),
    ).toMatchObject({
      name: 'Pending invite',
      pending: true,
      pendingFriendGroupId: null,
    })
    expect(JSON.stringify(activeList)).not.toContain(pendingEmail)

    const activeFriendList = await sharedCaller(active).listForFriend({
      friendAccountId: inviter,
    })
    const activeFriendRow = activeFriendList.sharedExpenses.find(
      (row) => row.id === draft.id,
    )!
    expect(
      activeFriendRow.participants.find(
        (participant) => participant.id === lpPending.id,
      ),
    ).toMatchObject({
      name: 'Pending invite',
      pending: true,
      pendingFriendGroupId: null,
    })
    expect(JSON.stringify(activeFriendList)).not.toContain(pendingEmail)

    // Legacy rows that persisted the real email fallback are neutralized by
    // queries and list projections too.
    await prisma.ledgerParticipant.update({
      where: { id: lpPending.id },
      data: { displayName: pendingEmail },
    })
    const legacyActiveDetail = await sharedCaller(active).get({
      sharedExpenseId: draft.id,
    })
    expect(
      legacyActiveDetail.sharedExpense.participants.find(
        (participant) => participant.id === lpPending.id,
      ),
    ).toMatchObject({ name: 'Pending invite' })
    expect(JSON.stringify(legacyActiveDetail)).not.toContain(pendingEmail)
    const legacyInviterDetail = await sharedCaller(inviter).get({
      sharedExpenseId: draft.id,
    })
    expect(
      legacyInviterDetail.sharedExpense.participants.find(
        (participant) => participant.id === lpPending.id,
      ),
    ).toMatchObject({ name: 'Pending invite' })
    expect(JSON.stringify(legacyInviterDetail)).not.toContain(pendingEmail)
    const legacyActiveList = await sharedCaller(active).list({
      query: 'Unlabeled pending dinner',
    })
    expect(
      legacyActiveList.sharedExpenses[0]!.participants.find(
        (participant) => participant.id === lpPending.id,
      ),
    ).toMatchObject({ name: 'Pending invite' })
    expect(JSON.stringify(legacyActiveList)).not.toContain(pendingEmail)
    const legacyInviterList = await sharedCaller(inviter).list({
      query: 'Unlabeled pending dinner',
    })
    expect(
      legacyInviterList.sharedExpenses[0]!.participants.find(
        (participant) => participant.id === lpPending.id,
      ),
    ).toMatchObject({ name: 'Pending invite' })
    expect(JSON.stringify(legacyInviterList)).not.toContain(pendingEmail)

    const legacyOffline = await groupsCaller(inviter).offlineSnapshot({
      groupId: pendingResult.groupId,
    })
    const legacyOfflineShared = legacyOffline.sharedExpenses.find(
      (row) => row.id === draft.id,
    )!
    expect(
      legacyOfflineShared.participants.find(
        (participant) => participant.id === lpPending.id,
      ),
    ).toMatchObject({ name: 'Pending invite', pending: true, accountId: null })
    expect(JSON.stringify(legacyOffline.sharedExpenses)).not.toContain(
      pendingEmail,
    )

    const legacyAwareness = await sharedCaller(inviter).settlementAwareness({
      sharedExpenseId: draft.id,
    })
    expect(
      legacyAwareness.pairs.find((pair) => pair.participantId === lpPending.id),
    ).toMatchObject({ name: 'Pending invite', pending: true, accountId: null })
    expect(JSON.stringify(legacyAwareness)).not.toContain(pendingEmail)

    const legacyReport = await loadExpenseReportData({
      groupId: pendingResult.groupId,
      from: new Date('2026-12-01T00:00:00.000Z'),
      to: new Date('2026-12-31T00:00:00.000Z'),
      viewerAccountId: inviter,
    })
    expect(
      legacyReport!.participants.find(
        (participant) => participant.id === lpPending.id,
      ),
    ).toMatchObject({ name: 'Pending invite' })
    expect(JSON.stringify(legacyReport!.participants)).not.toContain(
      pendingEmail,
    )

    await expect(
      sharedCaller(inviter).delete({ sharedExpenseId: draft.id }),
    ).resolves.toEqual({})
  })

  it('reconciles pending shared draft participants on email auto-accept and link acceptance', async () => {
    const emailCaller = `acct-shared-pe-c-${runId}`
    const emailRecipient = `acct-shared-pe-r-${runId}`
    const emailActive = `acct-shared-pe-a-${runId}`
    const linkCaller = `acct-shared-pl-c-${runId}`
    const linkRecipient = `acct-shared-pl-r-${runId}`
    const linkActive = `acct-shared-pl-a-${runId}`
    await createTestAccounts([
      { id: emailCaller, name: 'Email Caller' },
      { id: emailRecipient, name: 'Email Recipient' },
      { id: emailActive, name: 'Email Active' },
      { id: linkCaller, name: 'Link Caller' },
      { id: linkRecipient, name: 'Link Recipient' },
      { id: linkActive, name: 'Link Active' },
    ])

    const emailActiveGroupId = await makeFriendLedger(
      emailCaller,
      emailActive,
      'USD',
    )
    const emailPending = await createFriendLedger({
      callerAccountId: emailCaller,
      peer: { email: emails[emailRecipient]!, temporaryName: 'Email Pending' },
      currency: '$',
      currencyCode: 'USD',
    })
    await trackFriendGroup(emailPending.groupId)
    const emailDraft = await startDraftTracked(emailCaller, {
      requestId: crypto.randomUUID(),
      friendGroupIds: [emailActiveGroupId, emailPending.groupId],
    })
    const emailPendingParticipant = emailDraft.participants.find(
      (participant) => participant.pending,
    )!
    expect(emailPendingParticipant.accountId).toBeNull()
    const emailCallerParticipant = emailDraft.participants.find(
      (participant) => participant.accountId === emailCaller,
    )!
    // A draft can be published while the friend invitation is still pending.
    await expect(
      sharedCaller(emailCaller).create({
        sharedExpenseId: emailDraft.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpenseInput({
          title: 'Pending shared bill',
          amount: 1000,
          payer: emailCallerParticipant.id,
          paidFor: [emailCallerParticipant.id, emailPendingParticipant.id],
        }) as never,
      }),
    ).resolves.toEqual({ expenseId: emailDraft.id, version: 1 })

    // Only the inviter (an active member of the pending ledger) receives the
    // pending friend group ID; other active participants still see the pending
    // flag and display name, but the ledger ID is masked.
    const inviterDetail = await sharedCaller(emailCaller).get({
      sharedExpenseId: emailDraft.id,
    })
    expect(
      inviterDetail.sharedExpense.participants.find(
        (participant) => participant.id === emailPendingParticipant.id,
      ),
    ).toMatchObject({
      name: 'Email Pending',
      pending: true,
      pendingFriendGroupId: emailPending.groupId,
    })
    const participantDetail = await sharedCaller(emailActive).get({
      sharedExpenseId: emailDraft.id,
    })
    expect(
      participantDetail.sharedExpense.participants.find(
        (participant) => participant.id === emailPendingParticipant.id,
      ),
    ).toMatchObject({
      name: 'Email Pending',
      pending: true,
      pendingFriendGroupId: null,
    })
    expect(JSON.stringify(participantDetail)).not.toContain(
      emailPending.groupId,
    )

    const inviterList = await sharedCaller(emailCaller).listForFriend({
      friendAccountId: emailActive,
    })
    const inviterListRow = inviterList.sharedExpenses.find(
      (row) => row.id === emailDraft.id,
    )!
    expect(
      inviterListRow.participants.find(
        (participant) => participant.id === emailPendingParticipant.id,
      ),
    ).toMatchObject({
      name: 'Email Pending',
      pending: true,
      pendingFriendGroupId: emailPending.groupId,
    })
    expect(
      inviterListRow.paidFor.find(
        (share) => share.ledgerParticipant.id === emailPendingParticipant.id,
      )?.ledgerParticipant,
    ).toMatchObject({
      name: 'Email Pending',
      pending: true,
      pendingFriendGroupId: emailPending.groupId,
    })
    const participantList = await sharedCaller(emailActive).listForFriend({
      friendAccountId: emailCaller,
    })
    const participantListRow = participantList.sharedExpenses.find(
      (row) => row.id === emailDraft.id,
    )!
    expect(
      participantListRow.participants.find(
        (participant) => participant.id === emailPendingParticipant.id,
      ),
    ).toMatchObject({
      name: 'Email Pending',
      pending: true,
      pendingFriendGroupId: null,
    })
    expect(
      participantListRow.paidFor.find(
        (share) => share.ledgerParticipant.id === emailPendingParticipant.id,
      )?.ledgerParticipant,
    ).toMatchObject({
      name: 'Email Pending',
      pending: true,
      pendingFriendGroupId: null,
    })
    expect(JSON.stringify(participantList)).not.toContain(emailPending.groupId)

    await autoAcceptPendingFriendInvitationsForAccount({
      accountId: emailRecipient,
      accountEmail: emails[emailRecipient]!,
    })
    const emailRow = await prisma.sharedExpenseParticipant.findFirstOrThrow({
      where: {
        sharedExpenseId: emailDraft.id,
        ledgerParticipantId: emailPendingParticipant.id,
      },
    })
    expect(emailRow).toMatchObject({
      accountId: emailRecipient,
      pendingFriendGroupId: null,
      removedAt: null,
    })
    const emailGet = await sharedCaller(emailRecipient).get({
      sharedExpenseId: emailDraft.id,
    })
    expect(emailGet.sharedExpense).toMatchObject({
      id: emailDraft.id,
      expenseId: emailDraft.id,
      isDraft: false,
    })
    expect(emailGet.sharedExpense.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: emailPendingParticipant.id,
          accountId: emailRecipient,
          name: names[emailRecipient],
          pending: false,
          removed: false,
        }),
      ]),
    )

    const linkActiveGroupId = await makeFriendLedger(
      linkCaller,
      linkActive,
      'USD',
    )
    const linkPending = await createFriendLedger({
      callerAccountId: linkCaller,
      peer: { link: true, temporaryName: 'Link Pending' },
      currency: '$',
      currencyCode: 'USD',
    })
    await trackFriendGroup(linkPending.groupId)
    const linkDraft = await startDraftTracked(linkCaller, {
      requestId: crypto.randomUUID(),
      friendGroupIds: [linkActiveGroupId, linkPending.groupId],
    })
    const linkPendingParticipant = linkDraft.participants.find(
      (participant) => participant.pending,
    )!
    const token = 'token' in linkPending ? linkPending.token : undefined
    expect(token).toBeTruthy()
    await invitationsRouter.createCaller(makeAuth(linkRecipient)).acceptLink({
      token: token!,
      expectedGroupId: linkPending.groupId,
    })
    const linkRow = await prisma.sharedExpenseParticipant.findFirstOrThrow({
      where: {
        sharedExpenseId: linkDraft.id,
        ledgerParticipantId: linkPendingParticipant.id,
      },
    })
    expect(linkRow).toMatchObject({
      accountId: linkRecipient,
      pendingFriendGroupId: null,
      removedAt: null,
    })
    const linkGet = await sharedCaller(linkRecipient).get({
      sharedExpenseId: linkDraft.id,
    })
    expect(linkGet.sharedExpense.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: linkPendingParticipant.id,
          accountId: linkRecipient,
          name: names[linkRecipient],
          pending: false,
          removed: false,
        }),
      ]),
    )

    await sharedCaller(emailCaller).delete({
      sharedExpenseId: emailDraft.id,
    })
    await sharedCaller(linkCaller).deleteDraft({
      sharedExpenseId: linkDraft.id,
    })
  })

  it('reconciles pending draft participants and preserves ledger history during duplicate friend cleanup', async () => {
    const inviter = `acct-shared-dup-i-${runId}`
    const peer = `acct-shared-dup-p-${runId}`
    await createTestAccounts([
      { id: inviter, name: 'Dup Inviter' },
      { id: peer, name: 'Dup Peer' },
    ])
    const activeGroupId = await makeFriendLedger(inviter, peer, 'USD')
    const staleResult = await createFriendLedger({
      callerAccountId: inviter,
      peer: { email: emails[peer]!, temporaryName: 'Stale Dup Peer' },
      currency: '$',
      currencyCode: 'USD',
    })
    expect(staleResult.existed).toBe(false)
    const staleLedgerId = await trackFriendGroup(staleResult.groupId)
    const staleInvitation = await prisma.groupInvitation.findFirstOrThrow({
      where: {
        groupId: staleResult.groupId,
        status: GroupInvitationStatus.PENDING,
      },
    })
    const staleMember = await prisma.groupMember.findFirstOrThrow({
      where: { groupId: staleResult.groupId, status: GroupMemberStatus.ACTIVE },
      include: { ledgerParticipant: true },
    })
    const inviterLp = staleMember.ledgerParticipant!.id
    const pendingLp = staleInvitation.ledgerParticipantId!
    await groupsCaller(inviter).expenses.create({
      requestId: crypto.randomUUID(),
      groupId: staleResult.groupId,
      expense: canonicalExpenseInput({
        title: 'Pre-accept history',
        amount: 1000,
        payer: inviterLp,
        paidFor: [inviterLp, pendingLp],
      }) as never,
    })
    const staleExpense = await prisma.expense.findFirstOrThrow({
      where: { ledgerId: staleLedgerId },
    })

    const draft = await startDraftTracked(inviter, {
      requestId: crypto.randomUUID(),
      friendGroupIds: [staleResult.groupId],
    })
    const pendingParticipant = draft.participants.find(
      (participant) => participant.pending,
    )!

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await autoAcceptPendingFriendInvitationsForAccount({
        accountId: peer,
        accountEmail: emails[peer]!,
      })
    } finally {
      warnSpy.mockRestore()
    }

    const staleGroup = await prisma.group.findUnique({
      where: { id: staleResult.groupId },
      include: { ledger: true },
    })
    expect(staleGroup).not.toBeNull()
    expect(staleGroup!.friendPairKey).toBeNull()
    const staleInvitationRow = await prisma.groupInvitation.findUnique({
      where: { id: staleInvitation.id },
    })
    expect(staleInvitationRow).not.toBeNull()
    expect(staleInvitationRow!.status).toBe(GroupInvitationStatus.REVOKED)
    expect(staleInvitationRow!.revokedAt).not.toBeNull()
    expect(staleInvitationRow!.ledgerParticipantId).toBe(
      staleInvitation.ledgerParticipantId,
    )
    expect(
      await prisma.ledger.findUnique({ where: { id: staleLedgerId } }),
    ).not.toBeNull()
    expect(
      await prisma.expense.findUnique({ where: { id: staleExpense.id } }),
    ).not.toBeNull()
    // The retained nonempty ledger stays reachable to its owner.
    const staleGroupView = await groupsCaller(inviter).get({
      groupId: staleResult.groupId,
    })
    expect(staleGroupView.group.id).toBe(staleResult.groupId)
    // The retained group is history only: it is not selectable as a pending
    // friend, cannot be started as a new draft, and exposes no pending
    // friend shared-expense rows.
    const inviterFriends = await sharedCaller(inviter).friends()
    expect(
      inviterFriends.friends.some(
        (friend) => friend.friendGroupId === staleResult.groupId,
      ),
    ).toBe(false)
    await expect(
      sharedCaller(inviter).startDraft({
        requestId: crypto.randomUUID(),
        friendGroupIds: [staleResult.groupId],
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    expect(
      await sharedCaller(inviter).listForFriend({ friendAccountId: peer }),
    ).toEqual({ sharedExpenses: [] })
    expect(
      await prisma.sharedExpenseParticipant.count({
        where: { pendingFriendGroupId: staleResult.groupId },
      }),
    ).toBe(0)
    const staleLabels = await prisma.ledgerParticipant.findMany({
      where: { id: { in: [inviterLp, pendingLp] } },
      select: { id: true, displayName: true },
    })
    expect(
      staleLabels.find((participant) => participant.id === inviterLp)
        ?.displayName,
    ).toBe(names[inviter])
    expect(
      staleLabels.find((participant) => participant.id === pendingLp)
        ?.displayName,
    ).toBe('Stale Dup Peer')

    const row = await prisma.sharedExpenseParticipant.findFirstOrThrow({
      where: {
        sharedExpenseId: draft.id,
        ledgerParticipantId: pendingParticipant.id,
      },
    })
    expect(row).toMatchObject({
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
    expect(
      await prisma.group.findUnique({ where: { id: activeGroupId } }),
    ).not.toBeNull()
    await sharedCaller(inviter).deleteDraft({ sharedExpenseId: draft.id })
  })
})
