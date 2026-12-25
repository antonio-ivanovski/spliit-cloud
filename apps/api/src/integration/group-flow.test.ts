import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { prisma } from '@spliit/db'

import { groupsRouter } from '../trpc/routers/groups'
import { checkDbConnection, testRunId } from './setup'

await checkDbConnection()

describe('Group flow — real DB', () => {
  const runId = testRunId()
  const adminId = `acct-admin-${runId}`
  const adminEmail = `admin-${runId}@test.example`

  /** Created ledgers — delete in afterAll to cascade through all resources. */
  const ledgerIds: string[] = []
  function trackLedger(id: string) {
    ledgerIds.push(id)
  }
  /** Extra account IDs created inline in tests (beyond adminId). */
  const extraAccountIds: string[] = []

  function makeCaller(overrides?: { accountId?: string; email?: string }) {
    return groupsRouter.createCaller({
      auth: {
        session: { id: 'sess-test' },
        user: {
          id: overrides?.accountId ?? adminId,
          email: overrides?.email ?? adminEmail,
          emailVerified: true,
          name: 'Test Admin',
        },
      },
    } as never)
  }

  beforeAll(async () => {
    await prisma.user.upsert({
      where: { email: adminEmail },
      update: {},
      create: {
        id: adminId,
        email: adminEmail,
        emailVerified: true,
        name: 'Test Admin',
      },
    })
  })

  afterAll(async () => {
    // Delete ledgers first — cascades to groups, members, participants, expenses, etc.
    for (const lid of ledgerIds) {
      await prisma.ledger.delete({ where: { id: lid } }).catch(() => {})
    }
    await prisma.user.delete({ where: { id: adminId } }).catch(() => {})
    for (const aid of extraAccountIds) {
      await prisma.user.delete({ where: { id: aid } }).catch(() => {})
    }
  })

  // ------------------------------------------------------------------
  // 1. Create group with admin member
  // ------------------------------------------------------------------
  it('creates a group with the admin as an ADMIN / ACTIVE member', async () => {
    const caller = makeCaller()
    const result = await caller.create({
      requestId: crypto.randomUUID(),
      groupFormValues: {
        name: `Test Group ${runId}`,
        currency: '$',
        currencyCode: 'USD',
        participants: [{ name: 'Admin' }],
      },
    })

    expect(result).toHaveProperty('groupId')
    const groupId = result.groupId

    // Verify DB state
    const group = await prisma.group.findUnique({
      where: { id: groupId },
      include: {
        ledger: true,
        members: { include: { ledgerParticipant: true } },
      },
    })
    expect(group).not.toBeNull()
    expect(group!.name).toBe(`Test Group ${runId}`)
    expect(group!.ledger).not.toBeNull()
    expect(group!.ledger.currency).toBe('$')
    expect(group!.ledger.currencyCode).toBe('USD')
    trackLedger(group!.ledger.id)

    expect(group!.members).toHaveLength(1)
    expect(group!.members[0].accountId).toBe(adminId)
    expect(group!.members[0].role).toBe('ADMIN')
    expect(group!.members[0].status).toBe('ACTIVE')
    expect(group!.members[0].ledgerParticipant).not.toBeNull()

    // Cleanup: delete the group through the ledger
    await prisma.ledger.delete({ where: { id: group!.ledger.id } })
    ledgerIds.pop()
  })

  // ------------------------------------------------------------------
  // 2. Group-wide default entry currency
  // ------------------------------------------------------------------
  it('persists a default entry currency and normalizes same-as-settlement', async () => {
    const caller = makeCaller()
    const { groupId } = await caller.create({
      requestId: crypto.randomUUID(),
      groupFormValues: {
        name: `Entry ${runId}`,
        currency: '£',
        currencyCode: 'GBP',
        defaultEntryCurrencyCode: 'EUR',
        participants: [{ name: 'Admin' }],
      },
    })

    const created = await prisma.group.findUnique({
      where: { id: groupId },
      include: { ledger: true },
    })
    expect(created!.defaultEntryCurrencyCode).toBe('EUR')
    trackLedger(created!.ledger.id)

    // Same-as-settlement normalizes to null (collapsed by default).
    await caller.update({
      groupId,
      groupFormValues: {
        name: `Entry ${runId}`,
        currency: '£',
        currencyCode: 'GBP',
        defaultEntryCurrencyCode: 'GBP',
        participants: [{ name: 'Admin' }],
      },
    })
    const normalized = await prisma.group.findUnique({
      where: { id: groupId },
    })
    expect(normalized!.defaultEntryCurrencyCode).toBeNull()

    // A different entry currency stays editable via update.
    await caller.update({
      groupId,
      groupFormValues: {
        name: `Entry ${runId}`,
        currency: '£',
        currencyCode: 'GBP',
        defaultEntryCurrencyCode: 'USD',
        participants: [{ name: 'Admin' }],
      },
    })
    const edited = await prisma.group.findUnique({
      where: { id: groupId },
    })
    expect(edited!.defaultEntryCurrencyCode).toBe('USD')

    // An omitted key (stale/partial API caller) preserves the stored entry.
    await caller.update({
      groupId,
      groupFormValues: {
        name: `Entry ${runId} renamed`,
        currency: '£',
        currencyCode: 'GBP',
        participants: [{ name: 'Admin' }],
      },
    })
    const preserved = await prisma.group.findUnique({
      where: { id: groupId },
    })
    expect(preserved!.defaultEntryCurrencyCode).toBe('USD')
  })

  // ------------------------------------------------------------------
  // 3. Group-wide default settlement view
  // ------------------------------------------------------------------
  it('defaults the settlement view to SIMPLIFIED, persists updates, and preserves omitted updates', async () => {
    const caller = makeCaller()
    const { groupId } = await caller.create({
      requestId: crypto.randomUUID(),
      groupFormValues: {
        name: `View ${runId}`,
        currency: '$',
        currencyCode: 'USD',
        participants: [{ name: 'Admin' }],
      },
    })
    const created = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
      include: { ledger: true },
    })
    expect(created.defaultSettlementView).toBe('SIMPLIFIED')
    trackLedger(created.ledger.id)

    await caller.update({
      groupId,
      groupFormValues: {
        name: `View ${runId}`,
        currency: '$',
        currencyCode: 'USD',
        defaultSettlementView: 'DIRECT',
        participants: [{ name: 'Admin' }],
      },
    })
    expect(
      (await prisma.group.findUniqueOrThrow({ where: { id: groupId } }))
        .defaultSettlementView,
    ).toBe('DIRECT')

    // An omitted key (stale/partial API caller) preserves the stored view.
    await caller.update({
      groupId,
      groupFormValues: {
        name: `View ${runId} renamed`,
        currency: '$',
        currencyCode: 'USD',
        participants: [{ name: 'Admin' }],
      },
    })
    expect(
      (await prisma.group.findUniqueOrThrow({ where: { id: groupId } }))
        .defaultSettlementView,
    ).toBe('DIRECT')

    // Explicit SIMPLIFIED flips it back.
    await caller.update({
      groupId,
      groupFormValues: {
        name: `View ${runId} renamed`,
        currency: '$',
        currencyCode: 'USD',
        defaultSettlementView: 'SIMPLIFIED',
        participants: [{ name: 'Admin' }],
      },
    })
    expect(
      (await prisma.group.findUniqueOrThrow({ where: { id: groupId } }))
        .defaultSettlementView,
    ).toBe('SIMPLIFIED')
  })

  it('creates a group directly in DIRECT mode and exposes the view on reads', async () => {
    const caller = makeCaller()
    const { groupId } = await caller.create({
      requestId: crypto.randomUUID(),
      groupFormValues: {
        name: `Direct ${runId}`,
        currency: '$',
        currencyCode: 'USD',
        defaultSettlementView: 'DIRECT',
        participants: [{ name: 'Admin' }],
      },
    })
    const created = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
      include: { ledger: true },
    })
    expect(created.defaultSettlementView).toBe('DIRECT')
    trackLedger(created.ledger.id)

    const fetched = await caller.get({ groupId })
    expect(fetched.group.defaultSettlementView).toBe('DIRECT')
  })

  it('rejects settlement view changes from non-admin members', async () => {
    const caller = makeCaller()
    const memberId = `member-view-${runId}`
    extraAccountIds.push(memberId)
    await prisma.user.create({
      data: {
        id: memberId,
        email: `${memberId}@test.example`,
        emailVerified: true,
        name: 'Member View',
      },
    })
    const { groupId } = await caller.create({
      requestId: crypto.randomUUID(),
      groupFormValues: {
        name: `View auth ${runId}`,
        currency: '$',
        currencyCode: 'USD',
        participants: [{ name: 'Admin' }],
      },
    })
    const created = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
      include: { ledger: true },
    })
    trackLedger(created.ledger.id)
    await prisma.groupMember.create({
      data: {
        id: `gm-view-${runId}`,
        groupId,
        accountId: memberId,
        role: 'MEMBER',
        status: 'ACTIVE',
        joinedAt: new Date(),
      },
    })

    await expect(
      makeCaller({
        accountId: memberId,
        email: `${memberId}@test.example`,
      }).update({
        groupId,
        groupFormValues: {
          name: `View auth ${runId}`,
          currency: '$',
          currencyCode: 'USD',
          defaultSettlementView: 'DIRECT',
          participants: [{ name: 'Member' }],
        },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(
      (await prisma.group.findUniqueOrThrow({ where: { id: groupId } }))
        .defaultSettlementView,
    ).toBe('SIMPLIFIED')
  })

  // ------------------------------------------------------------------
  // 4. Balance calculation with 3 members and 2 expenses
  // ------------------------------------------------------------------
  it('computes correct balances for 3 members with 2 expenses', async () => {
    const caller = makeCaller()

    // Create group
    const { groupId } = await caller.create({
      requestId: crypto.randomUUID(),
      groupFormValues: {
        name: `Balances ${runId}`,
        currency: '$',
        currencyCode: 'USD',
        participants: [{ name: 'Admin' }],
      },
    })

    const group = await prisma.group.findUnique({
      where: { id: groupId },
      include: {
        ledger: true,
        members: { include: { ledgerParticipant: true } },
      },
    })
    const ledger = group!.ledger
    const adminParticipant = group!.members[0].ledgerParticipant!
    trackLedger(ledger.id)

    // Add 2 more members with ledger participants
    const member1Id = `m1-${runId}`
    const member2Id = `m2-${runId}`
    extraAccountIds.push(member1Id, member2Id)
    await prisma.user.createMany({
      data: [
        {
          id: member1Id,
          email: `m1-${runId}@test.example`,
          emailVerified: true,
          name: 'Member 1',
        },
        {
          id: member2Id,
          email: `m2-${runId}@test.example`,
          emailVerified: true,
          name: 'Member 2',
        },
      ],
    })

    const gm1 = await prisma.groupMember.create({
      data: {
        id: `gm-${member1Id}`,
        groupId,
        accountId: member1Id,
        role: 'MEMBER',
        status: 'ACTIVE',
        joinedAt: new Date(),
      },
    })
    const lp1 = await prisma.ledgerParticipant.create({
      data: {
        id: `lp-${member1Id}`,
        ledgerId: ledger.id,
        groupMemberId: gm1.id,
      },
    })

    const gm2 = await prisma.groupMember.create({
      data: {
        id: `gm-${member2Id}`,
        groupId,
        accountId: member2Id,
        role: 'MEMBER',
        status: 'ACTIVE',
        joinedAt: new Date(),
      },
    })
    const lp2 = await prisma.ledgerParticipant.create({
      data: {
        id: `lp-${member2Id}`,
        ledgerId: ledger.id,
        groupMemberId: gm2.id,
      },
    })

    // Expense 1: admin paid $30, split EVENLY among 3 → $10 each
    await caller.expenses.create({
      requestId: crypto.randomUUID(),
      groupId,
      expense: {
        title: 'Dinner',
        amount: 3000,
        paidByList: [{ participant: adminParticipant.id, shares: 3000 }],
        paidBySplitMode: 'BY_AMOUNT',
        isMultiPayer: false,
        paidFor: [
          { participant: adminParticipant.id, shares: 1 },
          { participant: lp1.id, shares: 1 },
          { participant: lp2.id, shares: 1 },
        ],
        category: 'general',
        splitMode: 'EVENLY',
        expenseDate: new Date().toISOString(),
        expenseTimeZone: 'UTC',
        documents: [],
        recurrenceRule: 'NONE',
      },
    })

    // Expense 2: member1 paid $15, split EVENLY among 3 → $5 each
    await caller.expenses.create({
      requestId: crypto.randomUUID(),
      groupId,
      expense: {
        title: 'Lunch',
        amount: 1500,
        paidByList: [{ participant: lp1.id, shares: 1500 }],
        paidBySplitMode: 'BY_AMOUNT',
        isMultiPayer: false,
        paidFor: [
          { participant: adminParticipant.id, shares: 1 },
          { participant: lp1.id, shares: 1 },
          { participant: lp2.id, shares: 1 },
        ],
        category: 'general',
        splitMode: 'EVENLY',
        expenseDate: new Date().toISOString(),
        expenseTimeZone: 'UTC',
        documents: [],
        recurrenceRule: 'NONE',
      },
    })

    // Verify balances
    // Admin: paid 3000, owes 1000+500=1500 → net +1500 (creditor)
    // Member1: paid 1500, owes 1000+500=1500 → net 0
    // Member2: paid 0, owes 1000+500=1500 → net -1500 (debtor)
    const balanceResult = await caller.balances.list({
      groupId,
    })
    expect(balanceResult).toHaveProperty('balances')
    expect(balanceResult).toHaveProperty('suggestedSettlements')

    // publicBalances only includes participants with non-zero totals
    expect(balanceResult.balances[adminParticipant.id].total).toBe(1500)
    expect(balanceResult.balances[lp1.id]).toBeUndefined()
    expect(balanceResult.balances[lp2.id].total).toBe(-1500)

    // (cleanup handled by afterAll via ledger cascade)
  })

  // ------------------------------------------------------------------
  // 4. Archive / unarchive group
  // ------------------------------------------------------------------
  it('archives and unarchives a group', async () => {
    const caller = makeCaller()

    const { groupId } = await caller.create({
      requestId: crypto.randomUUID(),
      groupFormValues: {
        name: `Archive ${runId}`,
        currency: '$',
        currencyCode: 'USD',
        participants: [{ name: 'Admin' }],
      },
    })
    const group = await prisma.group.findUnique({
      where: { id: groupId },
      select: { ledgerId: true },
    })
    trackLedger(group!.ledgerId)

    // Verify initially not archived
    let dbGroup = await prisma.group.findUnique({ where: { id: groupId } })
    expect(dbGroup!.archived).toBe(false)

    // Archive
    await caller.archive({ groupId, archived: true })
    dbGroup = await prisma.group.findUnique({ where: { id: groupId } })
    expect(dbGroup!.archived).toBe(true)

    // Unarchive
    await caller.archive({ groupId, archived: false })
    dbGroup = await prisma.group.findUnique({ where: { id: groupId } })
    expect(dbGroup!.archived).toBe(false)
  })
})
