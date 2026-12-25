import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import { prisma, type User } from '@spliit/db'

import { createFriendLedger } from '../lib/api/friends'
import { parseSharedExpenseFxSnapshots } from '../lib/api/shared-expenses/fx'
import {
  confirmSharedExpenseParticipantChange,
  prepareSharedExpenseParticipantChange,
} from '../lib/api/shared-expenses/participant-management'
import { SPLIIT_SCOPES } from '../lib/auth/scopes'
import { getMcpAudience } from '../lib/auth/urls'
import { clearCurrencyRateCache } from '../lib/currency-rates'
import { sharedExpensesRouter } from '../trpc/routers/sharedExpenses'
import { sharedExpenseParticipantsRouter } from '../trpc/routers/sharedExpenses/participants'
import { checkDbConnection, testRunId } from './setup'

await checkDbConnection()

const runId = testRunId()
const mcpAudience = getMcpAudience()
if (!mcpAudience) {
  throw new Error(
    'MCP_PUBLIC_URL must be configured for shared-expense approval FX tests',
  )
}

const createdAccountIds = new Set<string>()
const trackedGroupIds = new Set<string>()
const trackedLedgerIds = new Set<string>()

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

function participantsCaller(user: User) {
  return sharedExpenseParticipantsRouter.createCaller({
    auth: {
      session: { id: `sess-${user.id}`, createdAt: new Date() },
      user: authUser(user),
    },
  } as never)
}

function oauthCaller(user: User, scopes: readonly string[]) {
  return sharedExpensesRouter.createCaller({
    auth: {
      credentialKind: 'oauth',
      accessToken: `oauth-token-${user.id}`,
      scopes: [...scopes],
      audiences: [mcpAudience],
      user: authUser(user),
      session: { id: `oauth:${user.id}` },
    },
  } as never)
}

async function createAccount(label: string): Promise<User> {
  const id = `acct-shared-fxr-${label}-${runId}`
  createdAccountIds.add(id)
  return prisma.user.create({
    data: {
      id,
      email: `${id}@test.example`,
      emailVerified: true,
      name: `${label} FX retention`,
    },
  })
}

async function makeFriendLedger(
  from: User,
  to: User,
  currency: string,
  currencyCode: string | null,
) {
  const created = await createFriendLedger({
    callerAccountId: from.id,
    peer: { accountId: to.id },
    currency,
    currencyCode,
  })
  trackedGroupIds.add(created.groupId)
  const group = await prisma.group.findUniqueOrThrow({
    where: { id: created.groupId },
    select: { ledgerId: true },
  })
  trackedLedgerIds.add(group.ledgerId)
  return { groupId: created.groupId, ledgerId: group.ledgerId }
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

async function participantIds(sharedExpenseId: string) {
  const shared = await prisma.sharedExpense.findUniqueOrThrow({
    where: { id: sharedExpenseId },
    include: {
      participants: {
        select: { accountId: true, ledgerParticipantId: true },
      },
    },
  })
  return new Map(
    shared.participants
      .filter((participant) => participant.accountId != null)
      .map((participant) => [
        participant.accountId!,
        participant.ledgerParticipantId,
      ]),
  )
}

async function storedSnapshots(sharedExpenseId: string) {
  const row = await prisma.sharedExpense.findUniqueOrThrow({
    where: { id: sharedExpenseId },
    select: { fxSnapshots: true },
  })
  return parseSharedExpenseFxSnapshots(row.fxSnapshots)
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
      where: {
        OR: [
          { createdByAccountId: { in: [...createdAccountIds] } },
          {
            participants: {
              some: { accountId: { in: [...createdAccountIds] } },
            },
          },
        ],
      },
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

describe('shared expense FX retention and custom-currency approvals — real DB', () => {
  it('previews, validates and confirms MCP approval plans for a custom ledger currency', async () => {
    const alice = await createAccount('custom-a')
    const bob = await createAccount('custom-b')
    const ledger = await makeFriendLedger(alice, bob, '₳', null)
    const manage = oauthCaller(alice, [SPLIIT_SCOPES.sharedExpensesManage])

    const draft = await manage.startDraft({
      requestId: crypto.randomUUID(),
      friendGroupIds: [ledger.groupId],
    })
    trackedLedgerIds.add(draft.ledgerId)
    expect(draft.currency).toBe('₳')
    expect(draft.currencyCode).toBeNull()

    const prepared = await manage.prepare({
      sharedExpenseId: draft.id,
      amount: '30',
      title: 'Custom currency dinner',
      date: '2026-12-20',
    })
    expect(prepared.preview.fx.originalCurrency).toEqual({
      currency: '₳',
      currencyCode: null,
    })
    expect(prepared.preview.fx.snapshots).toEqual([])
    expect(prepared.preview.fx.legs).toEqual([
      expect.objectContaining({
        amount: 1500,
        convertedAmount: 1500,
        destination: { currency: '₳', currencyCode: null },
        snapshot: null,
      }),
    ])

    const confirmed = await manage.confirmCreate({
      confirmationToken: prepared.confirmationToken,
    })
    expect(confirmed).toMatchObject({
      sharedExpenseId: draft.id,
      version: 1,
    })
    const created = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
      include: { expense: true },
    })
    expect(created.expense).toMatchObject({
      amount: 3000,
      title: 'Custom currency dinner',
      version: 1,
    })
    expect(parseSharedExpenseFxSnapshots(created.fxSnapshots)).toEqual([])

    const updatePrepared = await manage.prepare({
      sharedExpenseId: draft.id,
      amount: '45',
      title: 'Custom currency dinner edited',
      date: '2026-12-20',
    })
    expect(updatePrepared.preview.operation).toBe('update')
    expect(updatePrepared.preview.fx.originalCurrency).toEqual({
      currency: '₳',
      currencyCode: null,
    })
    const updated = await manage.confirmUpdate({
      confirmationToken: updatePrepared.confirmationToken,
    })
    expect(updated).toEqual({
      sharedExpenseId: draft.id,
      expenseId: confirmed.expenseId,
      version: 2,
    })
    const afterUpdate = await prisma.sharedExpense.findUniqueOrThrow({
      where: { id: draft.id },
      include: { expense: true },
    })
    expect(afterUpdate.expense).toMatchObject({
      amount: 4500,
      title: 'Custom currency dinner edited',
      version: 2,
    })
  }, 20_000)

  it('retains a retired destination snapshot through participant removal and re-add', async () => {
    const alice = await createAccount('remove-a')
    const bob = await createAccount('remove-b')
    const carol = await createAccount('remove-c')
    await makeFriendLedger(alice, bob, '$', 'USD')
    const acLedger = await makeFriendLedger(alice, carol, '€', 'EUR')

    const caller = sessionCaller(alice)
    const draft = await caller.startDraft({
      requestId: crypto.randomUUID(),
      friendAccountIds: [bob.id, carol.id],
    })
    trackedLedgerIds.add(draft.ledgerId)
    expect(draft.currencyCode).toBe('USD')
    const ids = await participantIds(draft.id)
    const aliceId = ids.get(alice.id)!
    const bobId = ids.get(bob.id)!
    const carolId = ids.get(carol.id)!

    await caller.create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: canonicalExpense({
        title: 'Retired snapshot dinner',
        amount: 3000,
        payer: aliceId,
        paidFor: [aliceId, bobId, carolId],
      }) as never,
      manualRates: [
        { destination: { currency: '€', currencyCode: 'EUR' }, rate: 0.85 },
      ],
    })
    const initialSnapshots = await storedSnapshots(draft.id)
    expect(initialSnapshots).toEqual([
      expect.objectContaining({
        from: { currency: '$', currencyCode: 'USD' },
        to: { currency: '€', currencyCode: 'EUR' },
        rate: 0.85,
        source: 'CUSTOM',
        lookupDate: '2026-12-20',
        asOfDate: '2026-12-20',
        expenseDate: '2026-12-20',
      }),
    ])
    const eurSnapshot = initialSnapshots[0]!

    const removal = await participantsCaller(alice).prepare({
      sharedExpenseId: draft.id,
      expectedVersion: 1,
      addFriendGroupIds: [],
      removeParticipantIds: [carolId],
      reallocation: {
        paidBy: [],
        paidFor: [
          {
            fromParticipantId: carolId,
            to: [{ kind: 'participant', id: aliceId }],
          },
        ],
        includeAddedInPaidFor: false,
      },
    })
    expect(removal.confirmationToken).not.toBeNull()
    await participantsCaller(alice).confirm({
      confirmationToken: removal.confirmationToken!,
    })
    expect(await storedSnapshots(draft.id)).toEqual([eurSnapshot])

    const unexpectedFx = vi.fn(async () => {
      throw new Error('retired snapshot should be reused without an FX lookup')
    })
    const readd = await prepareSharedExpenseParticipantChange({
      accountId: alice.id,
      sharedExpenseId: draft.id,
      expectedVersion: 2,
      addFriendGroupIds: [acLedger.groupId],
      removeParticipantIds: [],
      reallocation: {
        paidBy: [],
        paidFor: [],
        includeAddedInPaidFor: true,
      },
      fx: { fetchImpl: unexpectedFx as never },
    })
    expect(readd.preview.blockers).toEqual([])
    expect(readd.confirmationToken).not.toBeNull()
    expect(unexpectedFx).not.toHaveBeenCalled()
    const restored = await confirmSharedExpenseParticipantChange({
      confirmationToken: readd.confirmationToken!,
      accountId: alice.id,
    })
    expect(restored.version).toBe(3)
    expect(await storedSnapshots(draft.id)).toEqual([eurSnapshot])
  }, 20_000)

  it('retains retired snapshots when a destination changes and through MCP approval updates', async () => {
    const alice = await createAccount('change-a')
    const bob = await createAccount('change-b')
    const carol = await createAccount('change-c')
    await makeFriendLedger(alice, bob, '$', 'USD')
    const acLedger = await makeFriendLedger(alice, carol, '€', 'EUR')

    const caller = sessionCaller(alice)
    const draft = await caller.startDraft({
      requestId: crypto.randomUUID(),
      friendAccountIds: [bob.id, carol.id],
    })
    trackedLedgerIds.add(draft.ledgerId)
    const ids = await participantIds(draft.id)
    const aliceId = ids.get(alice.id)!
    const bobId = ids.get(bob.id)!
    const carolId = ids.get(carol.id)!

    const expense = canonicalExpense({
      title: 'Destination change dinner',
      amount: 3000,
      payer: aliceId,
      paidFor: [aliceId, bobId, carolId],
    })
    await caller.create({
      sharedExpenseId: draft.id,
      requestId: crypto.randomUUID(),
      expense: expense as never,
      manualRates: [
        { destination: { currency: '€', currencyCode: 'EUR' }, rate: 0.85 },
      ],
    })
    const eurSnapshot = (await storedSnapshots(draft.id))[0]!

    await prisma.ledger.update({
      where: { id: acLedger.ledgerId },
      data: { currency: '£', currencyCode: 'GBP' },
    })
    await caller.update({
      sharedExpenseId: draft.id,
      expenseId: draft.id,
      expectedVersion: 1,
      expense: {
        ...expense,
        title: 'Destination change dinner edited',
      } as never,
      manualRates: [
        { destination: { currency: '£', currencyCode: 'GBP' }, rate: 0.7 },
      ],
    })
    const afterChange = await storedSnapshots(draft.id)
    expect(afterChange).toHaveLength(2)
    expect(
      afterChange.find((snapshot) => snapshot.to.currencyCode === 'EUR'),
    ).toEqual(eurSnapshot)
    expect(
      afterChange.find((snapshot) => snapshot.to.currencyCode === 'GBP'),
    ).toMatchObject({
      from: { currency: '$', currencyCode: 'USD' },
      to: { currency: '£', currencyCode: 'GBP' },
      rate: 0.7,
      source: 'CUSTOM',
    })

    const unexpectedFx = vi.fn(async () => {
      throw new Error('approved snapshot should not query live FX')
    })
    vi.stubGlobal('fetch', unexpectedFx)
    const manage = oauthCaller(alice, [SPLIIT_SCOPES.sharedExpensesManage])
    const prepared = await manage.prepare({
      sharedExpenseId: draft.id,
      amount: '35',
      title: 'Approval keeps retired FX history',
      date: '2026-12-20',
    })
    expect(unexpectedFx).not.toHaveBeenCalled()
    expect(prepared.preview.fx.snapshots).toEqual([
      expect.objectContaining({
        to: { currency: '£', currencyCode: 'GBP' },
        rate: 0.7,
        source: 'CUSTOM',
      }),
    ])
    const confirmed = await manage.confirmUpdate({
      confirmationToken: prepared.confirmationToken,
    })
    expect(confirmed.version).toBe(3)
    expect(unexpectedFx).not.toHaveBeenCalled()

    const afterApproval = await storedSnapshots(draft.id)
    expect(afterApproval).toHaveLength(2)
    expect(
      afterApproval.find((snapshot) => snapshot.to.currencyCode === 'EUR'),
    ).toEqual(eurSnapshot)
    expect(
      afterApproval.find((snapshot) => snapshot.to.currencyCode === 'GBP'),
    ).toMatchObject({
      from: { currency: '$', currencyCode: 'USD' },
      to: { currency: '£', currencyCode: 'GBP' },
      rate: 0.7,
      source: 'CUSTOM',
    })
  }, 20_000)
})
