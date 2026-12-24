import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { prisma } from '@spliit/db'

import { OFFLINE_CONTRACT_VERSION } from '../trpc/outputs/offline'
import { groupsRouter } from '../trpc/routers/groups'
import { checkDbConnection, testRunId } from './setup'

await checkDbConnection()

/**
 * Offline catalog/snapshot integrity + authorization against a real database.
 * Mock-based unit tests cover the wider matrix (FRIEND, recurrence, 500-cap,
 * parity); these tests prove the procedures work end-to-end with real rows.
 * Requires the integration database; fails at load when unreachable.
 */
describe('Offline catalog/snapshot — real DB', () => {
  const runId = testRunId()
  const adminId = `acct-off-${runId}`
  const adminEmail = `off-${runId}@test.example`
  const outsiderId = `acct-off-out-${runId}`
  const outsiderEmail = `off-out-${runId}@test.example`

  const ledgerIds: string[] = []
  function trackLedger(id: string) {
    ledgerIds.push(id)
  }

  function makeCaller(accountId = adminId, email = adminEmail) {
    return groupsRouter.createCaller({
      auth: {
        session: { id: 'sess-test' },
        user: { id: accountId, email, emailVerified: true, name: 'Offline' },
      },
    } as never)
  }

  beforeAll(async () => {
    for (const [id, email] of [
      [adminId, adminEmail],
      [outsiderId, outsiderEmail],
    ] as const) {
      await prisma.user.upsert({
        where: { email },
        update: {},
        create: { id, email, emailVerified: true, name: 'Offline' },
      })
    }
  })

  afterAll(async () => {
    for (const lid of ledgerIds) {
      await prisma.ledger.delete({ where: { id: lid } }).catch(() => {})
    }
    await prisma.user.delete({ where: { id: adminId } }).catch(() => {})
    await prisma.user.delete({ where: { id: outsiderId } }).catch(() => {})
  })

  async function createGroupWithExpense(name: string): Promise<{
    groupId: string
    participantId: string
  }> {
    const caller = makeCaller()
    const { groupId } = await caller.create({
      requestId: crypto.randomUUID(),
      groupFormValues: {
        name,
        currency: '$',
        currencyCode: 'USD',
        participants: [{ name: 'Admin' }],
      },
    })
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
      include: {
        ledger: true,
        members: { include: { ledgerParticipant: true } },
      },
    })
    trackLedger(group.ledger.id)
    const participantId = group.members[0]!.ledgerParticipant!.id
    await caller.expenses.create({
      requestId: crypto.randomUUID(),
      groupId,
      expense: {
        title: `Dinner ${runId}`,
        amount: 2500,
        paidByList: [{ participant: participantId, shares: 2500 }],
        paidBySplitMode: 'BY_AMOUNT' as const,
        isMultiPayer: false,
        paidFor: [{ participant: participantId, shares: 1 }],
        category: 'general' as const,
        splitMode: 'EVENLY' as const,
        expenseDate: new Date().toISOString(),
        expenseTimeZone: 'UTC',
        documents: [],
        recurrenceRule: 'NONE' as const,
      },
    })
    return { groupId, participantId }
  }

  it('lists member groups in the offline catalog with MEMBER access', async () => {
    const { groupId } = await createGroupWithExpense(`Offline ${runId}`)
    const catalog = await makeCaller().offlineCatalog()
    const entry = catalog.groups.find((g) => g.overview.id === groupId)
    expect(entry).toBeDefined()
    expect(entry!.overview.access).toBe('MEMBER')
    expect(entry!.overview.viewKey).toBeNull()
    expect(catalog.accountId).toBe(adminId)
    expect(catalog.schemaVersion).toBe(OFFLINE_CONTRACT_VERSION)
  })

  it('invalidates cached permissions when deletion is scheduled and cancelled', async () => {
    const caller = makeCaller()
    const { groupId } = await createGroupWithExpense(`Pending ${runId}`)
    const before = await caller.offlineSnapshot({ groupId })
    const { scheduledDeletionAt } = await caller.delete({ groupId })
    const entry = (await caller.offlineCatalog()).groups.find(
      (row) => row.overview.id === groupId,
    )!
    expect(entry.revision).not.toBe(before.revision)
    expect(entry.overview.scheduledDeletionAt).toEqual(scheduledDeletionAt)
    const pending = await caller.offlineSnapshot({ groupId })
    expect(pending.group.viewer.canMutate).toBe(false)
    expect(pending.group.group.deletionRequestedById).toBe(adminId)
    expect(pending.expenses[0]!.detail.permissions.canEdit).toBe(false)

    await caller.cancelDeletion({ groupId })
    const restored = await caller.offlineSnapshot({ groupId })
    expect(restored.revision).not.toBe(pending.revision)
    expect(restored.expenses[0]!.detail.permissions.canEdit).toBe(true)
  })

  it('returns a coherent snapshot with matching list/detail ids and no URLs', async () => {
    const { groupId } = await createGroupWithExpense(`Snapshot ${runId}`)
    const snapshot = await makeCaller().offlineSnapshot({ groupId })
    expect(snapshot.schemaVersion).toBe(OFFLINE_CONTRACT_VERSION)
    expect(snapshot.accountId).toBe(adminId)
    expect(snapshot.groupId).toBe(groupId)
    expect(snapshot.group.viewer.source).toBe('MEMBER')
    expect(snapshot.group.currentMember?.status).toBe('ACTIVE')
    expect(snapshot.expenses.length).toBeGreaterThan(0)
    const listIds = snapshot.expenses.map((e) => e.list.id)
    const detailIds = snapshot.expenses.map((e) => e.detail.id)
    expect(new Set(listIds).size).toBe(listIds.length)
    expect([...listIds].sort()).toEqual([...detailIds].sort())
    for (const record of snapshot.expenses) {
      expect(record.list.documentCount).toBe(record.detail.documents.length)
      for (const doc of record.detail.documents) {
        expect(Object.keys(doc).sort()).toEqual([
          'contentType',
          'fileName',
          'height',
          'id',
          'width',
        ])
      }
    }
    // No tokens or document URLs anywhere in the wire payload.
    expect(JSON.stringify(snapshot)).not.toMatch(/https?:\/\/|token|secret/i)
    expect(snapshot.balances).toBeDefined()
    expect(snapshot.downloadedCount).toBe(snapshot.expenses.length)
    expect(snapshot.hasMore).toBe(
      snapshot.totalCount > snapshot.downloadedCount,
    )
  })

  it('snapshots comments, budgets, presets, subgroups, and recent activity', async () => {
    const { groupId } = await createGroupWithExpense(`Sections ${runId}`)
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
      include: {
        ledger: true,
        members: { include: { ledgerParticipant: true } },
      },
    })
    const expense = await prisma.expense.findFirstOrThrow({
      where: { ledgerId: group.ledger.id },
    })
    const participantId = group.members[0]!.ledgerParticipant!.id
    await prisma.expenseComment.create({
      data: {
        id: `cmt-off-${runId}`,
        expenseId: expense.id,
        authorAccountId: adminId,
        authorName: 'Offline',
        text: 'Remember the receipt',
      },
    })
    await prisma.groupBudget.create({
      data: {
        id: `bud-off-${runId}`,
        groupId,
        ledgerId: group.ledger.id,
        name: 'Groceries',
        amount: 50000,
        period: 'MONTHLY',
        timeZone: 'UTC',
        createdByAccountId: adminId,
      },
    })
    await prisma.splitPreset.create({
      data: {
        id: `preset-off-${runId}`,
        groupId,
        scopeKey: 'GROUP',
        name: 'Equal',
        nameKey: 'equal',
        target: 'PAID_FOR',
        splitMode: 'EVENLY',
        participants: {
          create: [{ participantId, shares: 1 }],
        },
      },
    })
    await prisma.subgroup.create({
      data: {
        id: `sg-off-${runId}`,
        groupId,
        name: 'Trip crew',
        members: { create: [{ ledgerParticipantId: participantId }] },
      },
    })
    await prisma.activity.create({
      data: {
        id: `act-off-${runId}`,
        ledgerId: group.ledger.id,
        type: 'GROUP_UPDATED',
      },
    })

    const snapshot = await makeCaller().offlineSnapshot({ groupId })
    const detail = snapshot.expenses.find((e) => e.detail.id === expense.id)!
    expect(detail).toBeDefined()
    expect(detail.detail.comments.map((comment) => comment.id)).toContain(
      `cmt-off-${runId}`,
    )
    expect(snapshot.budgets.map((budget) => budget.id)).toContain(
      `bud-off-${runId}`,
    )
    expect(snapshot.splitPresets.presets.map((preset) => preset.id)).toContain(
      `preset-off-${runId}`,
    )
    expect(snapshot.subgroups.subgroups.map((sub) => sub.id)).toContain(
      `sg-off-${runId}`,
    )
    expect(snapshot.activities.map((activity) => activity.id)).toContain(
      `act-off-${runId}`,
    )
    expect(snapshot.activityTotalCount).toBeGreaterThanOrEqual(
      snapshot.activities.length,
    )
    expect(snapshot.activityHasMore).toBe(
      snapshot.activityTotalCount > snapshot.activities.length,
    )
  })

  it('includes archived groups in the offline catalog', async () => {
    const { groupId } = await createGroupWithExpense(`Archived ${runId}`)
    await prisma.group.update({
      where: { id: groupId },
      data: { archived: true },
    })
    const catalog = await makeCaller().offlineCatalog()
    const entry = catalog.groups.find((g) => g.overview.id === groupId)
    expect(entry).toBeDefined()
    expect(entry!.overview.access).toBe('MEMBER')
    const snapshot = await makeCaller().offlineSnapshot({ groupId })
    expect(snapshot.groupId).toBe(groupId)
  })

  it('rejects nonmembers and inactive memberships with FORBIDDEN', async () => {
    const { groupId } = await createGroupWithExpense(`Private ${runId}`)
    const outsider = makeCaller(outsiderId, outsiderEmail)
    await expect(outsider.offlineSnapshot({ groupId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    const member = await prisma.groupMember.findFirstOrThrow({
      where: { groupId, accountId: adminId },
    })
    await prisma.groupMember.update({
      where: { id: member.id },
      data: { status: 'LEFT' },
    })
    try {
      await expect(
        makeCaller().offlineSnapshot({ groupId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    } finally {
      await prisma.groupMember.update({
        where: { id: member.id },
        data: { status: 'ACTIVE' },
      })
    }
  })
})
