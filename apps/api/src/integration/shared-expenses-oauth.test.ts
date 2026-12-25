import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import { prisma, type User } from '@spliit/db'

import { getGroupBalances } from '../lib/api/balances'
import { createFriendLedger } from '../lib/api/friends'
import { CREATE_OPERATIONS } from '../lib/api/idempotency'
import { createSharedExpense } from '../lib/api/shared-expenses'
import { requireSharedExpenseApproval } from '../lib/api/shared-expenses/approval'
import { parseSharedExpenseFxSnapshots } from '../lib/api/shared-expenses/fx'
import { ASSISTANT_WRITE_SCOPE, SPLIIT_SCOPES } from '../lib/auth/scopes'
import { getApiBaseUrl, getMcpAudience } from '../lib/auth/urls'
import { clearCurrencyRateCache } from '../lib/currency-rates'
import { sharedExpensesRouter } from '../trpc/routers/sharedExpenses'
import { openSharedExpenseConfirmation } from '../trpc/routers/sharedExpenses/confirmation'
import { checkDbConnection, testRunId } from './setup'

await checkDbConnection()

const runId = testRunId()
const apiAudience = getApiBaseUrl()
const mcpAudience = getMcpAudience()

if (!mcpAudience) {
  throw new Error(
    'MCP_PUBLIC_URL must be configured for shared-expense OAuth integration tests',
  )
}

const ALL_SHARED_SCOPES = [
  SPLIIT_SCOPES.sharedExpensesRead,
  SPLIIT_SCOPES.sharedExpensesManage,
  SPLIIT_SCOPES.sharedExpensesDelete,
] as const

type Fixture = {
  a: User
  b: User
  friendGroupId: string
  ledgerId: string
}

const trackedAccountIds = new Set<string>()
const trackedGroupIds = new Set<string>()
const trackedLedgerIds = new Set<string>()

function trackLedger(ledgerId: string) {
  trackedLedgerIds.add(ledgerId)
}

async function createFixture(
  label: string,
  currencyCode: 'USD' | 'EUR' = 'USD',
): Promise<Fixture> {
  const suffix = `${label}-${runId}`
  const aId = `acct-shared-oauth-a-${suffix}`
  const bId = `acct-shared-oauth-b-${suffix}`
  trackedAccountIds.add(aId)
  trackedAccountIds.add(bId)

  const [a, b] = await Promise.all([
    prisma.user.create({
      data: {
        id: aId,
        email: `${aId}@test.example`,
        emailVerified: true,
        name: `Alice OAuth ${label}`,
      },
    }),
    prisma.user.create({
      data: {
        id: bId,
        email: `${bId}@test.example`,
        emailVerified: true,
        name: `Bob OAuth ${label}`,
      },
    }),
  ])

  const created = await createFriendLedger({
    callerAccountId: aId,
    peer: { accountId: bId },
    currency: currencyCode === 'EUR' ? '€' : '$',
    currencyCode,
  })
  trackedGroupIds.add(created.groupId)
  const group = await prisma.group.findUniqueOrThrow({
    where: { id: created.groupId },
    select: { ledgerId: true },
  })
  trackLedger(group.ledgerId)

  return {
    a,
    b,
    friendGroupId: created.groupId,
    ledgerId: group.ledgerId,
  }
}

function authUser(user: User) {
  return {
    ...user,
    image: user.image ?? null,
    anonymousOnboardingCompleted: true,
  }
}

function sessionCaller(user: User) {
  return sharedExpensesRouter.createCaller({
    auth: {
      session: { id: `sess-${user.id}`, createdAt: new Date() },
      user: authUser(user),
    },
  } as never)
}

function oauthCaller(
  user: User,
  options: { scopes: readonly string[]; audiences?: readonly string[] },
) {
  return sharedExpensesRouter.createCaller({
    auth: {
      credentialKind: 'oauth',
      accessToken: `oauth-token-${user.id}`,
      scopes: [...options.scopes],
      audiences: [...(options.audiences ?? [mcpAudience])],
      user: authUser(user),
      session: { id: `oauth:${user.id}` },
    },
  } as never)
}

function canonicalExpenseInput(args: {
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

async function startDraftWithSession(
  user: User,
  friendGroupId: string,
  currencyCode?: string,
) {
  const draft = await sessionCaller(user).startDraft({
    requestId: crypto.randomUUID(),
    friendGroupIds: [friendGroupId],
    ...(currencyCode ? { currencyCode } : {}),
  })
  trackLedger(draft.ledgerId)
  return draft
}

async function publishWithSession(
  fixture: Fixture,
  title: string,
  amount = 3000,
) {
  const caller = sessionCaller(fixture.a)
  const draft = await startDraftWithSession(fixture.a, fixture.friendGroupId)
  const payer = draft.participants.find(
    (participant) => participant.accountId === fixture.a.id,
  )
  if (!payer) throw new Error('Fixture draft is missing the caller participant')
  const created = await caller.create({
    sharedExpenseId: draft.id,
    requestId: crypto.randomUUID(),
    expense: canonicalExpenseInput({
      title,
      amount,
      payer: payer.id,
      paidFor: draft.participants.map((participant) => participant.id),
    }) as never,
  })
  return { draft, created }
}

async function publishViaMcp(fixture: Fixture, title: string) {
  const manage = oauthCaller(fixture.a, {
    scopes: [SPLIIT_SCOPES.sharedExpensesManage],
  })
  const draft = await manage.startDraft({
    requestId: crypto.randomUUID(),
    friendGroupIds: [fixture.friendGroupId],
  })
  trackLedger(draft.ledgerId)
  const prepared = await manage.prepare({
    sharedExpenseId: draft.id,
    amount: '30',
    title,
    date: '2026-12-20',
  })
  const confirmed = await manage.confirmCreate({
    confirmationToken: prepared.confirmationToken,
  })
  return { manage, draft, prepared, confirmed }
}

function stubFrankfurter(initialRate: number) {
  const state = {
    rate: initialRate,
    calls: [] as Array<{ date: string; base: string; quotes: string[] }>,
  }
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    )
    const date = url.searchParams.get('date') ?? ''
    const base = url.searchParams.get('base') ?? ''
    const quotes = (url.searchParams.get('quotes') ?? '')
      .split(',')
      .filter(Boolean)
    state.calls.push({ date, base, quotes })
    return Response.json(
      quotes.map((quote) => ({
        date,
        base,
        quote,
        rate: state.rate,
      })),
    )
  })
  vi.stubGlobal('fetch', fetchMock)
  return { state, fetchMock }
}

async function startMixedDraftFixture(label: string) {
  const fixture = await createFixture(label, 'EUR')
  const manage = oauthCaller(fixture.a, {
    scopes: [SPLIIT_SCOPES.sharedExpensesManage],
  })
  const draft = await manage.startDraft({
    requestId: crypto.randomUUID(),
    friendGroupIds: [fixture.friendGroupId],
    currencyCode: 'USD',
  })
  trackLedger(draft.ledgerId)
  const callerParticipant = draft.participants.find(
    (participant) => participant.accountId === fixture.a.id,
  )
  const friendParticipant = draft.participants.find(
    (participant) => participant.accountId === fixture.b.id,
  )
  if (!callerParticipant || !friendParticipant) {
    throw new Error('Mixed draft is missing a participant')
  }
  return { fixture, manage, draft, callerParticipant, friendParticipant }
}

afterEach(() => {
  vi.unstubAllGlobals()
  clearCurrencyRateCache()
})

afterAll(async () => {
  const discoveredGroups = await prisma.group
    .findMany({
      where: {
        members: {
          some: { accountId: { in: [...trackedAccountIds] } },
        },
      },
      select: { id: true, ledgerId: true },
    })
    .catch(() => [])
  for (const group of discoveredGroups) {
    trackedGroupIds.add(group.id)
    trackLedger(group.ledgerId)
  }

  const discoveredShared = await prisma.sharedExpense
    .findMany({
      where: {
        OR: [
          { createdByAccountId: { in: [...trackedAccountIds] } },
          {
            participants: {
              some: { accountId: { in: [...trackedAccountIds] } },
            },
          },
        ],
      },
      select: { ledgerId: true },
    })
    .catch(() => [])
  for (const row of discoveredShared) trackLedger(row.ledgerId)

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
    .deleteMany({ where: { id: { in: [...trackedAccountIds] } } })
    .catch(() => {})
})

describe('shared expense MCP procedure boundaries — real DB', () => {
  it('serves friends, list, get, and startDraft to sessions and minimal MCP scopes', async () => {
    const fixture = await createFixture('allow')
    const { draft, created } = await publishWithSession(fixture, 'Fuel')
    const readOnly = oauthCaller(fixture.a, {
      scopes: [SPLIIT_SCOPES.sharedExpensesRead],
    })
    const manageOnly = oauthCaller(fixture.a, {
      scopes: [SPLIIT_SCOPES.sharedExpensesManage],
    })
    const session = sessionCaller(fixture.a)

    // Browser sessions keep full access.
    const sessionFriends = await session.friends()
    expect(sessionFriends.friends).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          friendGroupId: fixture.friendGroupId,
          accountId: fixture.b.id,
          name: fixture.b.name,
          pending: false,
        }),
      ]),
    )
    const sessionList = await session.list({
      friendGroupId: fixture.friendGroupId,
    })
    expect(sessionList.sharedExpenses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: draft.id,
          expenseId: created.expenseId,
          title: 'Fuel',
        }),
      ]),
    )
    const sessionGet = await session.get({
      sharedExpenseId: draft.id,
    })
    expect(sessionGet.sharedExpense).toMatchObject({
      id: draft.id,
      expenseId: created.expenseId,
      isDraft: false,
    })
    const sessionDraft = await startDraftWithSession(
      fixture.a,
      fixture.friendGroupId,
    )
    expect(sessionDraft.participants).toHaveLength(2)

    // MCP read scope alone opens friends/list/get.
    const friends = await readOnly.friends()
    expect(friends.friends).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          friendGroupId: fixture.friendGroupId,
          accountId: fixture.b.id,
          pending: false,
        }),
      ]),
    )
    const list = await readOnly.list({
      friendGroupId: fixture.friendGroupId,
    })
    expect(list.sharedExpenses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: draft.id,
          expenseId: created.expenseId,
        }),
      ]),
    )
    const get = await readOnly.get({ sharedExpenseId: draft.id })
    expect(get.sharedExpense).toMatchObject({
      id: draft.id,
      expenseId: created.expenseId,
      isDraft: false,
    })

    // MCP manage scope alone starts a draft (and implies read for get).
    const mcpDraft = await manageOnly.startDraft({
      requestId: crypto.randomUUID(),
      friendGroupIds: [fixture.friendGroupId],
    })
    trackLedger(mcpDraft.ledgerId)
    expect(mcpDraft.participants).toHaveLength(2)
    expect(
      mcpDraft.participants.map((participant) => participant.accountId),
    ).toEqual(expect.arrayContaining([fixture.a.id, fixture.b.id]))
    const getWithManage = await manageOnly.get({
      sharedExpenseId: mcpDraft.id,
    })
    expect(getWithManage.sharedExpense.isDraft).toBe(true)
  }, 20_000)

  it('rejects API-audience tokens and missing or unrelated scopes on friends, startDraft, list, and get', async () => {
    const fixture = await createFixture('deny')
    const { draft } = await publishWithSession(fixture, 'Parking')
    const apiWide = oauthCaller(fixture.a, {
      scopes: ALL_SHARED_SCOPES,
      audiences: [apiAudience],
    })
    const unrelated = oauthCaller(fixture.a, {
      scopes: [SPLIIT_SCOPES.groupsRead],
    })
    const legacyAssistant = oauthCaller(fixture.a, {
      scopes: [ASSISTANT_WRITE_SCOPE],
    })
    const readOnly = oauthCaller(fixture.a, {
      scopes: [SPLIIT_SCOPES.sharedExpensesRead],
    })
    const beforeCount = await prisma.sharedExpense.count({
      where: { createdByAccountId: fixture.a.id },
    })

    // RFC 8707 separation: an API-resource token cannot reach these
    // MCP-audience procedures even with every shared-expense scope.
    await expect(apiWide.friends()).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })
    await expect(apiWide.list({})).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })
    await expect(
      apiWide.get({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      apiWide.startDraft({
        requestId: crypto.randomUUID(),
        friendGroupIds: [fixture.friendGroupId],
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // Read procedures need the shared-expense read scope (or an implying
    // manage/delete scope), not group/expense/legacy assistant scopes.
    for (const caller of [unrelated, legacyAssistant]) {
      await expect(caller.friends()).rejects.toMatchObject({
        code: 'FORBIDDEN',
      })
      await expect(caller.list({})).rejects.toMatchObject({
        code: 'FORBIDDEN',
      })
      await expect(
        caller.get({ sharedExpenseId: draft.id }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    }

    // startDraft needs the manage scope, not read or legacy write.
    await expect(
      readOnly.startDraft({
        requestId: crypto.randomUUID(),
        friendGroupIds: [fixture.friendGroupId],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      legacyAssistant.startDraft({
        requestId: crypto.randomUUID(),
        friendGroupIds: [fixture.friendGroupId],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })

    await expect(
      prisma.sharedExpense.count({
        where: { createdByAccountId: fixture.a.id },
      }),
    ).resolves.toBe(beforeCount)
  }, 20_000)

  it('publishes only through the sealed prepare/review/confirm flow with OAuth manage scope', async () => {
    const fixture = await createFixture('sealed')
    const manage = oauthCaller(fixture.a, {
      scopes: [SPLIIT_SCOPES.sharedExpensesManage],
    })
    const readOnly = oauthCaller(fixture.a, {
      scopes: [SPLIIT_SCOPES.sharedExpensesRead],
    })
    const peerManage = oauthCaller(fixture.b, {
      scopes: [SPLIIT_SCOPES.sharedExpensesManage],
    })
    const apiManage = oauthCaller(fixture.a, {
      scopes: ALL_SHARED_SCOPES,
      audiences: [apiAudience],
    })

    const draft = await manage.startDraft({
      requestId: crypto.randomUUID(),
      friendGroupIds: [fixture.friendGroupId],
    })
    trackLedger(draft.ledgerId)
    expect(draft.participants).toHaveLength(2)

    const prepareInput = {
      sharedExpenseId: draft.id,
      amount: '30',
      title: 'Taxi',
      date: '2026-12-20',
    }
    await expect(readOnly.prepare(prepareInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    await expect(apiManage.prepare(prepareInput)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })

    const prepared = await manage.prepare(prepareInput)
    expect(prepared.preview).toMatchObject({
      operation: 'create',
      title: 'Taxi',
      amountMinor: 3000,
      sharedExpense: {
        id: draft.id,
        isDraft: true,
        expenseId: null,
      },
    })
    await expect(
      prisma.sharedExpense.findUniqueOrThrow({
        where: { id: draft.id },
        select: { expenseId: true },
      }),
    ).resolves.toEqual({ expenseId: null })
    await expect(
      prisma.expense.count({ where: { ledgerId: draft.ledgerId } }),
    ).resolves.toBe(0)

    await expect(
      readOnly.review({
        confirmationToken: prepared.confirmationToken,
      }),
    ).resolves.toMatchObject({ kind: 'create' })

    // The sealed token is bound to the account and to its operation, and
    // confirming requires the manage scope. None of these attempt a write.
    await expect(
      readOnly.confirmCreate({
        confirmationToken: prepared.confirmationToken,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      peerManage.confirmCreate({
        confirmationToken: prepared.confirmationToken,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      manage.confirmUpdate({
        confirmationToken: prepared.confirmationToken,
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    await expect(
      prisma.sharedExpense.findUniqueOrThrow({
        where: { id: draft.id },
        select: { expenseId: true },
      }),
    ).resolves.toEqual({ expenseId: null })
    await expect(
      prisma.expense.count({ where: { ledgerId: draft.ledgerId } }),
    ).resolves.toBe(0)

    const confirmed = await manage.confirmCreate({
      confirmationToken: prepared.confirmationToken,
    })
    expect(confirmed.sharedExpenseId).toBe(draft.id)
    expect(confirmed.version).toBe(1)

    const stored = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
      include: { expense: true },
    })
    expect(stored.expenseId).toBe(confirmed.expenseId)
    expect(stored.expense).toMatchObject({
      id: confirmed.expenseId,
      title: 'Taxi',
      amount: 3000,
      version: 1,
      createdByAccountId: fixture.a.id,
    })

    // Replaying the unchanged sealed token returns the same creation.
    const replay = await manage.confirmCreate({
      confirmationToken: prepared.confirmationToken,
    })
    expect(replay).toEqual(confirmed)
    await expect(
      prisma.expense.count({ where: { ledgerId: draft.ledgerId } }),
    ).resolves.toBe(1)

    const fetched = await readOnly.get({ sharedExpenseId: draft.id })
    expect(fetched.sharedExpense).toMatchObject({
      id: draft.id,
      expenseId: confirmed.expenseId,
      isDraft: false,
    })
    const listed = await readOnly.list({
      friendGroupId: fixture.friendGroupId,
    })
    expect(listed.sharedExpenses.map((entry) => entry.id)).toContain(draft.id)
  }, 20_000)

  it('keeps raw create, update, delete, and deleteDraft session-only for OAuth tokens', async () => {
    const fixture = await createFixture('raw')
    const published = await publishWithSession(fixture, 'Original')
    const draft = await startDraftWithSession(fixture.a, fixture.friendGroupId)
    const wide = oauthCaller(fixture.a, { scopes: ALL_SHARED_SCOPES })

    const draftPayer = draft.participants.find(
      (participant) => participant.accountId === fixture.a.id,
    )
    const publishedPayer = published.draft.participants.find(
      (participant) => participant.accountId === fixture.a.id,
    )
    if (!draftPayer || !publishedPayer) {
      throw new Error('Fixture draft is missing the caller participant')
    }

    await expect(
      wide.create({
        sharedExpenseId: draft.id,
        requestId: crypto.randomUUID(),
        expense: canonicalExpenseInput({
          title: 'Sneaky create',
          amount: 3000,
          payer: draftPayer.id,
          paidFor: draft.participants.map((participant) => participant.id),
        }) as never,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    await expect(
      wide.update({
        sharedExpenseId: published.draft.id,
        expenseId: published.created.expenseId,
        expectedVersion: 1,
        expense: canonicalExpenseInput({
          title: 'Sneaky update',
          amount: 3000,
          payer: publishedPayer.id,
          paidFor: published.draft.participants.map(
            (participant) => participant.id,
          ),
        }) as never,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    await expect(
      wide.delete({ sharedExpenseId: published.draft.id }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      wide.deleteDraft({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    await expect(
      prisma.sharedExpense.findUnique({
        where: { id: draft.id },
        select: { id: true, expenseId: true },
      }),
    ).resolves.toEqual({ id: draft.id, expenseId: null })
    await expect(
      prisma.expense.count({ where: { ledgerId: draft.ledgerId } }),
    ).resolves.toBe(0)
    await expect(
      prisma.expense.findUnique({
        where: { id: published.created.expenseId },
        select: { title: true, version: true },
      }),
    ).resolves.toEqual({ title: 'Original', version: 1 })
    await expect(
      prisma.sharedExpense.findUnique({
        where: { id: published.draft.id },
        select: { id: true },
      }),
    ).resolves.toEqual({ id: published.draft.id })
    await expect(
      prisma.ledger.findUnique({
        where: { id: draft.ledgerId },
        select: { id: true },
      }),
    ).resolves.toEqual({ id: draft.ledgerId })
  }, 20_000)

  it('rejects a stale confirmed delete after an edit and deletes after a fresh preview', async () => {
    const fixture = await createFixture('stale')
    const { draft, confirmed } = await publishViaMcp(fixture, 'Dinner')
    expect(confirmed.version).toBe(1)
    const deleteOnly = oauthCaller(fixture.a, {
      scopes: [SPLIIT_SCOPES.sharedExpensesDelete],
    })
    const manageOnly = oauthCaller(fixture.a, {
      scopes: [SPLIIT_SCOPES.sharedExpensesManage],
    })

    await expect(
      manageOnly.prepareDelete({ sharedExpenseId: draft.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })

    const staleDelete = await deleteOnly.prepareDelete({
      sharedExpenseId: draft.id,
    })
    expect(staleDelete.preview).toMatchObject({
      operation: 'delete',
      sharedExpenseId: draft.id,
      expenseId: confirmed.expenseId,
      isDraft: false,
    })

    const updatePreview = await manageOnly.prepare({
      sharedExpenseId: draft.id,
      amount: '45',
      title: 'Dinner edited',
      date: '2026-12-20',
    })
    const updated = await manageOnly.confirmUpdate({
      confirmationToken: updatePreview.confirmationToken,
    })
    expect(updated).toEqual({
      sharedExpenseId: draft.id,
      expenseId: confirmed.expenseId,
      version: 2,
    })

    await expect(
      deleteOnly.confirmDelete({
        confirmationToken: staleDelete.confirmationToken,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    const kept = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
      include: { expense: true, ledger: true },
    })
    expect(kept.expenseId).toBe(confirmed.expenseId)
    expect(kept.expense).toMatchObject({
      id: confirmed.expenseId,
      title: 'Dinner edited',
      amount: 4500,
      version: 2,
    })
    expect(kept.ledger.id).toBe(draft.ledgerId)

    const freshDelete = await deleteOnly.prepareDelete({
      sharedExpenseId: draft.id,
    })
    await expect(
      deleteOnly.confirmDelete({
        confirmationToken: freshDelete.confirmationToken,
      }),
    ).resolves.toEqual({ sharedExpenseId: draft.id, deleted: true })

    await expect(
      prisma.sharedExpense.findUnique({ where: { id: draft.id } }),
    ).resolves.toBeNull()
    await expect(
      prisma.expense.findUnique({ where: { id: confirmed.expenseId } }),
    ).resolves.toBeNull()
    await expect(
      prisma.ledger.findUnique({ where: { id: draft.ledgerId } }),
    ).resolves.toBeNull()
    await expect(
      prisma.group.findUnique({ where: { id: fixture.friendGroupId } }),
    ).resolves.not.toBeNull()
  }, 20_000)

  it('rechecks the sealed version under the delete transaction row lock', async () => {
    const fixture = await createFixture('atomic')
    const { draft, confirmed } = await publishViaMcp(fixture, 'Atomic')
    expect(confirmed.version).toBe(1)
    const deleteOnly = oauthCaller(fixture.a, {
      scopes: [SPLIIT_SCOPES.sharedExpensesDelete],
    })
    const prepared = await deleteOnly.prepareDelete({
      sharedExpenseId: draft.id,
    })

    let releaseEdit!: () => void
    const editGate = new Promise<void>((resolve) => {
      releaseEdit = resolve
    })
    let editLocked!: () => void
    const lockReady = new Promise<void>((resolve) => {
      editLocked = resolve
    })

    const editTransaction = prisma
      .$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "SharedExpense" WHERE "id" = ${draft.id} FOR UPDATE`
          editLocked()
          await editGate
          await tx.expense.update({
            where: { id: confirmed.expenseId },
            data: {
              title: 'Edited during delete',
              version: { increment: 1 },
            },
          })
        },
        { timeout: 15_000, maxWait: 5_000 },
      )
      .catch((error) => {
        editLocked()
        throw error
      })

    let outcome:
      | { ok: true; value: unknown }
      | { ok: false; error: unknown }
      | null = null
    let inFlight: Promise<void> | null = null
    let sawLockWait = false
    try {
      await lockReady
      inFlight = deleteOnly
        .confirmDelete({
          confirmationToken: prepared.confirmationToken,
        })
        .then(
          (value) => {
            outcome = { ok: true, value }
          },
          (error) => {
            outcome = { ok: false, error }
          },
        )
      const deadline = Date.now() + 5_000
      while (!outcome && Date.now() < deadline) {
        const [row] = await prisma.$queryRaw<Array<{ waiting: number }>>`
            SELECT count(*)::int AS waiting
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND state = 'active'
              AND query ILIKE '%SharedExpense%'
          `
        if ((row?.waiting ?? 0) > 0) {
          sawLockWait = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    } finally {
      releaseEdit()
    }
    await editTransaction
    if (inFlight) await inFlight

    if (!sawLockWait) {
      const detail =
        outcome && !outcome.ok ? outcome.error : (outcome?.value ?? 'none')
      throw new Error(
        `confirmDelete did not wait on the delete transaction row lock: ${String(detail)}`,
      )
    }
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT' },
    })

    const kept = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
      include: { expense: true, ledger: true },
    })
    expect(kept.expenseId).toBe(confirmed.expenseId)
    expect(kept.expense).toMatchObject({
      id: confirmed.expenseId,
      title: 'Edited during delete',
      version: 2,
    })
    expect(kept.ledger.id).toBe(draft.ledgerId)
  }, 20_000)

  it('publishes and updates mixed-currency costs from the sealed FX plan with market provenance', async () => {
    const { fixture, manage, draft, callerParticipant, friendParticipant } =
      await startMixedDraftFixture('mixed')
    const { state } = stubFrankfurter(0.9)
    const readOnly = oauthCaller(fixture.a, {
      scopes: [SPLIIT_SCOPES.sharedExpensesRead],
    })
    expect(draft.currency).toBe('$')
    expect(draft.currencyCode).toBe('USD')

    const prepared = await manage.prepare({
      sharedExpenseId: draft.id,
      amount: '30',
      title: 'Mixed dinner',
      date: '2026-12-20',
    })
    expect(state.calls).toHaveLength(1)
    expect(prepared.preview.fx.originalCurrency).toEqual({
      currency: '$',
      currencyCode: 'USD',
    })
    expect(prepared.preview.fx.lookupDate).toBe('2026-12-20')
    expect(prepared.preview.fx.legs).toEqual([
      expect.objectContaining({
        from: friendParticipant.id,
        to: callerParticipant.id,
        amount: 1500,
        convertedAmount: 1350,
        destination: { currency: '€', currencyCode: 'EUR' },
        snapshot: expect.objectContaining({
          from: { currency: '$', currencyCode: 'USD' },
          to: { currency: '€', currencyCode: 'EUR' },
          rate: 0.9,
          source: 'EXCHANGE',
          lookupDate: '2026-12-20',
          asOfDate: '2026-12-20',
          providerSources: [
            { provider: 'frankfurter', base: 'USD', target: 'EUR' },
          ],
        }),
      }),
    ])
    expect(prepared.preview.fx.snapshots).toEqual([
      expect.objectContaining({
        to: { currency: '€', currencyCode: 'EUR' },
        rate: 0.9,
        source: 'EXCHANGE',
      }),
    ])
    expect(prepared.preview.participantFingerprint).toMatch(/^[0-9a-f]{64}$/)

    const claims = await openSharedExpenseConfirmation(
      prepared.confirmationToken,
    )
    expect(claims.approval).toEqual({
      participantFingerprint: prepared.preview.participantFingerprint,
      fx: prepared.preview.fx,
    })
    const review = await readOnly.review({
      confirmationToken: prepared.confirmationToken,
    })
    expect(review.kind).toBe('create')
    expect(review.summary).toContain('15.00 USD -> 13.50 EUR')
    expect(review.summary).toContain('0.9 market rate')
    expect(review.summary).toContain(prepared.preview.participantFingerprint)
    expect(review.summary).not.toContain('manual rate')

    // A market move after preview cannot change the approved cost: confirm
    // and the mutation use the sealed EXCHANGE snapshot without provider I/O.
    state.rate = 0.5
    clearCurrencyRateCache()
    const confirmed = await manage.confirmCreate({
      confirmationToken: prepared.confirmationToken,
    })
    expect(confirmed).toMatchObject({
      sharedExpenseId: draft.id,
      version: 1,
    })
    expect(state.calls).toHaveLength(1)

    const stored = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
      include: { expense: true },
    })
    expect(stored.expenseId).toBe(confirmed.expenseId)
    expect(stored.expense).toMatchObject({
      id: confirmed.expenseId,
      title: 'Mixed dinner',
      amount: 3000,
      version: 1,
    })
    expect(parseSharedExpenseFxSnapshots(stored.fxSnapshots)).toEqual([
      expect.objectContaining({
        from: { currency: '$', currencyCode: 'USD' },
        to: { currency: '€', currencyCode: 'EUR' },
        rate: 0.9,
        source: 'EXCHANGE',
        lookupDate: '2026-12-20',
        asOfDate: '2026-12-20',
        providerSources: [
          { provider: 'frankfurter', base: 'USD', target: 'EUR' },
        ],
      }),
    ])
    const balances = await getGroupBalances(fixture.friendGroupId)
    expect(
      Object.values(balances)
        .map((balance) => balance.total)
        .sort((left, right) => left - right),
    ).toEqual([-1350, 1350])

    // Replaying the unchanged sealed token returns the stored creation and
    // does not fetch rates again even with the cache cleared.
    clearCurrencyRateCache()
    await expect(
      manage.confirmCreate({
        confirmationToken: prepared.confirmationToken,
      }),
    ).resolves.toEqual(confirmed)
    expect(state.calls).toHaveLength(1)

    const updatePrepared = await manage.prepare({
      sharedExpenseId: draft.id,
      amount: '45',
      title: 'Mixed dinner edited',
      date: '2026-12-20',
    })
    expect(updatePrepared.preview.operation).toBe('update')
    expect(updatePrepared.preview.fx.legs[0]).toMatchObject({
      amount: 2250,
      convertedAmount: 2025,
      destination: { currency: '€', currencyCode: 'EUR' },
      snapshot: expect.objectContaining({
        rate: 0.9,
        source: 'EXCHANGE',
      }),
    })
    expect(state.calls).toHaveLength(1)
    const updateClaims = await openSharedExpenseConfirmation(
      updatePrepared.confirmationToken,
    )
    expect(updateClaims.approval).toEqual({
      participantFingerprint: updatePrepared.preview.participantFingerprint,
      fx: updatePrepared.preview.fx,
    })
    const updateReview = await readOnly.review({
      confirmationToken: updatePrepared.confirmationToken,
    })
    expect(updateReview.kind).toBe('update')
    expect(updateReview.summary).toContain('Update shared expense')
    expect(updateReview.summary).toContain('22.50 USD -> 20.25 EUR')
    expect(updateReview.summary).toContain('0.9 market rate')

    const updated = await manage.confirmUpdate({
      confirmationToken: updatePrepared.confirmationToken,
    })
    expect(updated).toEqual({
      sharedExpenseId: draft.id,
      expenseId: confirmed.expenseId,
      version: 2,
    })
    expect(state.calls).toHaveLength(1)
    const afterUpdate = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
      include: { expense: true },
    })
    expect(afterUpdate.expense).toMatchObject({
      amount: 4500,
      version: 2,
      title: 'Mixed dinner edited',
    })
    expect(parseSharedExpenseFxSnapshots(afterUpdate.fxSnapshots)).toEqual([
      expect.objectContaining({
        rate: 0.9,
        source: 'EXCHANGE',
        to: { currency: '€', currencyCode: 'EUR' },
      }),
    ])
    const updatedBalances = await getGroupBalances(fixture.friendGroupId)
    expect(
      Object.values(updatedBalances)
        .map((balance) => balance.total)
        .sort((left, right) => left - right),
    ).toEqual([-2025, 2025])
  }, 20_000)

  it('rejects changed participants after preview with CONFLICT and no provider call', async () => {
    const { fixture, manage, draft } =
      await startMixedDraftFixture('stale-participant')
    const { state } = stubFrankfurter(0.9)
    const prepared = await manage.prepare({
      sharedExpenseId: draft.id,
      amount: '30',
      title: 'Stale participant dinner',
      date: '2026-12-20',
    })
    expect(state.calls).toHaveLength(1)

    await prisma.sharedExpenseParticipant.updateMany({
      where: {
        sharedExpenseId: draft.id,
        accountId: fixture.b.id,
      },
      data: { removedAt: new Date() },
    })
    await expect(
      manage.confirmCreate({
        confirmationToken: prepared.confirmationToken,
      }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('participants changed'),
    })
    expect(state.calls).toHaveLength(1)
    await expect(
      prisma.sharedExpense.findUniqueOrThrow({
        where: { id: draft.id },
        select: { expenseId: true },
      }),
    ).resolves.toEqual({ expenseId: null })
    await expect(
      prisma.expense.count({ where: { ledgerId: draft.ledgerId } }),
    ).resolves.toBe(0)
  }, 20_000)

  it('rejects changed FX destinations inside the mutation transaction even when router revalidation is bypassed', async () => {
    const { fixture, manage, draft } =
      await startMixedDraftFixture('stale-destination')
    const { state } = stubFrankfurter(0.9)
    const prepared = await manage.prepare({
      sharedExpenseId: draft.id,
      amount: '30',
      title: 'Stale destination dinner',
      date: '2026-12-20',
    })
    expect(state.calls).toHaveLength(1)
    const claims = await openSharedExpenseConfirmation(
      prepared.confirmationToken,
    )
    const approval = requireSharedExpenseApproval(claims)
    if (!claims.expense) throw new Error('Prepared claim missing expense')

    await prisma.ledger.update({
      where: { id: fixture.ledgerId },
      data: { currency: '£', currencyCode: 'GBP' },
    })

    await expect(
      createSharedExpense({
        sharedExpenseId: draft.id,
        requestId: claims.requestId,
        expense: claims.expense,
        accountId: fixture.a.id,
        approval,
      }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('FX destination'),
    })
    expect(state.calls).toHaveLength(1)
    await expect(
      prisma.sharedExpense.findUniqueOrThrow({
        where: { id: draft.id },
        select: { expenseId: true },
      }),
    ).resolves.toEqual({ expenseId: null })
    await expect(
      prisma.expense.count({ where: { ledgerId: draft.ledgerId } }),
    ).resolves.toBe(0)
    await expect(
      prisma.idempotencyRequest.findUnique({
        where: {
          accountId_operation_requestId: {
            accountId: fixture.a.id,
            operation: CREATE_OPERATIONS.sharedExpense,
            requestId: claims.requestId,
          },
        },
      }),
    ).resolves.toBeNull()

    await expect(
      manage.confirmCreate({
        confirmationToken: prepared.confirmationToken,
      }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('FX destination'),
    })
    expect(state.calls).toHaveLength(1)
  }, 20_000)

  it('preserves manual CUSTOM rate provenance through an MCP update approval', async () => {
    const fixture = await createFixture('custom-rate', 'EUR')
    const { state } = stubFrankfurter(0.9)
    const draft = await startDraftWithSession(
      fixture.a,
      fixture.friendGroupId,
      'USD',
    )
    const payer = draft.participants.find(
      (participant) => participant.accountId === fixture.a.id,
    )
    if (!payer) throw new Error('Custom fixture draft missing payer')
    const created = await sessionCaller(fixture.a).create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: canonicalExpenseInput({
        title: 'Manual rate dinner',
        amount: 3000,
        payer: payer.id,
        paidFor: draft.participants.map((participant) => participant.id),
      }) as never,
      manualRates: [
        {
          destination: { currency: '€', currencyCode: 'EUR' },
          rate: 0.8,
        },
      ],
    })
    expect(
      parseSharedExpenseFxSnapshots(
        (
          await prisma.sharedExpense.findUniqueOrThrow({
            where: { id: draft.id },
            select: { fxSnapshots: true },
          })
        ).fxSnapshots,
      ),
    ).toEqual([
      expect.objectContaining({
        rate: 0.8,
        source: 'CUSTOM',
        to: { currency: '€', currencyCode: 'EUR' },
      }),
    ])

    const manage = oauthCaller(fixture.a, {
      scopes: [SPLIIT_SCOPES.sharedExpensesManage],
    })
    const prepared = await manage.prepare({
      sharedExpenseId: draft.id,
      amount: '30',
      title: 'Manual rate dinner edited',
      date: '2026-12-20',
    })
    expect(state.calls).toHaveLength(0)
    expect(prepared.preview.fx.legs[0]).toMatchObject({
      amount: 1500,
      convertedAmount: 1200,
      destination: { currency: '€', currencyCode: 'EUR' },
      snapshot: expect.objectContaining({
        rate: 0.8,
        source: 'CUSTOM',
      }),
    })
    const review = await manage.review({
      confirmationToken: prepared.confirmationToken,
    })
    expect(review.summary).toContain('15.00 USD -> 12.00 EUR')
    expect(review.summary).toContain('0.8 manual rate')
    expect(review.summary).not.toContain('market rate')

    const updated = await manage.confirmUpdate({
      confirmationToken: prepared.confirmationToken,
    })
    expect(updated).toEqual({
      sharedExpenseId: draft.id,
      expenseId: created.expenseId,
      version: 2,
    })
    expect(state.calls).toHaveLength(0)
    expect(
      parseSharedExpenseFxSnapshots(
        (
          await prisma.sharedExpense.findUniqueOrThrow({
            where: { id: draft.id },
            select: { fxSnapshots: true },
          })
        ).fxSnapshots,
      ),
    ).toEqual([
      expect.objectContaining({
        rate: 0.8,
        source: 'CUSTOM',
        to: { currency: '€', currencyCode: 'EUR' },
      }),
    ])
  }, 20_000)
})
