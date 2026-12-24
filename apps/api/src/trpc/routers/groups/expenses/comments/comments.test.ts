import { beforeEach, describe, expect, it, vi } from 'vitest'

import '../../../../../test/mocks'
import type * as DeliveryPlanner from '../../../../../lib/notifications/delivery-planner'
import { planActivityNotificationDeliveries } from '../../../../../lib/notifications/delivery-planner'
import { prismaMock } from '../../../../../test/state'
import { groupsRouter } from '../../index'

vi.mock(
  '../../../../../lib/notifications/delivery-planner',
  async (importOriginal) => {
    const actual = await importOriginal<typeof DeliveryPlanner>()
    return {
      ...actual,
      planActivityNotificationDeliveries: vi.fn(async () => []),
    }
  },
)

const planDeliveriesMock = vi.mocked(planActivityNotificationDeliveries)

beforeEach(() => {
  planDeliveriesMock.mockClear()
})

const groupId = 'group-1'
const expenseId = 'expense-1'
const accountId = 'account-1'

function caller(userId = accountId) {
  return groupsRouter.createCaller({
    auth: {
      session: { id: 'session-1' },
      user: {
        id: userId,
        email: 'alice@example.com',
        emailVerified: true,
        name: 'Alice',
        image: 'alice.png',
      },
    },
  } as never)
}

function activeMember() {
  prismaMock.groupMember.findUnique.mockResolvedValue({
    id: 'member-1',
    groupId,
    accountId,
    status: 'ACTIVE',
    role: 'MEMBER',
    ledgerParticipant: null,
  } as never)
}

describe('groups.expenses.comments', () => {
  it('disables comment deletion while group deletion is pending', async () => {
    activeMember()
    prismaMock.group.findUnique.mockResolvedValue({
      id: groupId,
      name: 'Trip',
      groupType: 'GROUP',
      archived: false,
      scheduledDeletionAt: new Date('2026-08-01T00:00:00.000Z'),
      ledgerId: 'ledger-1',
      ledger: { id: 'ledger-1', currencyCode: null },
    } as never)
    prismaMock.expense.findFirst.mockResolvedValue({ id: expenseId } as never)
    prismaMock.expenseComment.findMany.mockResolvedValue([
      {
        id: 'comment-1',
        expenseId,
        authorAccountId: accountId,
        authorName: 'Alice',
        authorAccount: { image: 'alice.png' },
        text: 'First',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ] as never)

    const result = await caller().expenses.comments.list({
      groupId,
      expenseId,
    })

    expect(result.comments[0]).toMatchObject({ canDelete: false })
  })

  it('lists oldest-first comments using the public DTO', async () => {
    activeMember()
    prismaMock.expense.findFirst.mockResolvedValue({ id: expenseId } as never)
    prismaMock.expenseComment.findMany.mockResolvedValue([
      {
        id: 'comment-1',
        expenseId,
        authorAccountId: accountId,
        authorName: 'Alice',
        authorAccount: { image: 'alice.png' },
        text: 'First',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
      {
        id: 'comment-2',
        expenseId,
        authorAccountId: null,
        authorName: 'Former account',
        authorAccount: null,
        text: 'Second',
        createdAt: new Date('2026-01-02T00:00:00Z'),
      },
    ] as never)

    const result = await caller().expenses.comments.list({
      groupId,
      expenseId,
    })

    expect(result.comments).toEqual([
      {
        id: 'comment-1',
        body: 'First',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        author: { accountId, name: 'Alice', image: 'alice.png' },
        canDelete: true,
      },
      {
        id: 'comment-2',
        body: 'Second',
        createdAt: new Date('2026-01-02T00:00:00Z'),
        author: { accountId: null, name: 'Former account', image: null },
        canDelete: false,
      },
    ])
  })

  it('keeps author images for public view-only readers', async () => {
    prismaMock.group.findUnique.mockResolvedValue({
      id: groupId,
      name: 'Trip',
      groupType: 'GROUP',
      publicViewKey: 'view-secret',
      ledgerId: 'ledger-1',
      ledger: { id: 'ledger-1', currencyCode: null },
      archived: false,
    } as never)
    prismaMock.groupMember.findUnique.mockResolvedValue(null as never)
    prismaMock.groupInvitation.findFirst.mockResolvedValue(null as never)
    prismaMock.expense.findFirst.mockResolvedValue({ id: expenseId } as never)
    prismaMock.expenseComment.findMany.mockResolvedValue([
      {
        id: 'comment-1',
        expenseId,
        authorAccountId: accountId,
        authorName: 'Alice',
        authorAccount: { image: 'alice.png' },
        text: 'First',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ] as never)

    const result = await caller().expenses.comments.list({
      groupId,
      expenseId,
      viewKey: 'view-secret',
    })

    expect(result.comments).toEqual([
      {
        id: 'comment-1',
        body: 'First',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        author: { accountId: 'public', name: 'Alice', image: 'alice.png' },
        canDelete: false,
      },
    ])
  })

  it('trims and notifies without writing a comment activity', async () => {
    activeMember()
    prismaMock.expense.findFirst.mockResolvedValue({
      id: expenseId,
      title: 'Dinner',
    } as never)
    prismaMock.expenseComment.create.mockResolvedValue({
      id: 'comment-1',
      expenseId,
      authorAccountId: accountId,
      authorName: 'Alice',
      authorAccount: { image: 'alice.png' },
      text: 'Hello',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    } as never)

    const result = await caller().expenses.comments.create({
      requestId: crypto.randomUUID(),
      groupId,
      expenseId,
      body: '  Hello  ',
    })

    expect(result.comment.body).toBe('Hello')
    expect(prismaMock.expenseComment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ text: 'Hello' }),
      }),
    )
    expect(prismaMock.activity.create).not.toHaveBeenCalled()
    expect(planDeliveriesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({
          activityId: null,
          type: 'EXPENSE_COMMENTED',
          groupId,
          subject: { type: 'EXPENSE', id: expenseId },
        }),
      }),
    )
  })

  it('bounds the comment activity excerpt to 160 characters', async () => {
    activeMember()
    prismaMock.expense.findFirst.mockResolvedValue({
      id: expenseId,
      title: 'Dinner',
    } as never)
    prismaMock.expenseComment.create.mockResolvedValue({
      id: 'comment-1',
      expenseId,
      authorAccountId: accountId,
      authorName: 'Alice',
      authorAccount: { image: 'alice.png' },
      text: 'x'.repeat(200),
      createdAt: new Date('2026-01-01T00:00:00Z'),
    } as never)

    await caller().expenses.comments.create({
      requestId: crypto.randomUUID(),
      groupId,
      expenseId,
      body: 'x'.repeat(200),
    })

    expect(planDeliveriesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({
          type: 'EXPENSE_COMMENTED',
          data: expect.objectContaining({
            kind: 'expense_comment',
            commentId: 'comment-1',
            expenseTitle: 'Dinner',
            authorName: 'Alice',
            excerpt: 'x'.repeat(160),
          }),
        }),
      }),
    )
  })

  it('rejects writes to archived groups', async () => {
    prismaMock.group.findUnique.mockResolvedValue({
      id: groupId,
      ledgerId: 'ledger-1',
      archived: true,
      ledger: { currencyCode: null },
    } as never)
    activeMember()

    await expect(
      caller().expenses.comments.create({
        requestId: crypto.randomUUID(),
        groupId,
        expenseId,
        body: 'Hello',
      }),
    ).rejects.toThrow(/archived/i)
    expect(prismaMock.expenseComment.create).not.toHaveBeenCalled()
  })

  it('rejects comments longer than 500 characters', async () => {
    await expect(
      caller().expenses.comments.create({
        requestId: crypto.randomUUID(),
        groupId,
        expenseId,
        body: 'x'.repeat(501),
      }),
    ).rejects.toThrow()
    expect(prismaMock.expenseComment.create).not.toHaveBeenCalled()
  })

  it('allows deletion only by the author and scopes missing comments', async () => {
    activeMember()
    prismaMock.expenseComment.findFirst.mockResolvedValue({
      id: 'comment-1',
      expenseId,
      authorAccountId: 'other-account',
    } as never)
    await expect(
      caller().expenses.comments.delete({
        groupId,
        expenseId,
        commentId: 'comment-1',
      }),
    ).rejects.toThrow(/author/i)
    expect(prismaMock.expenseComment.delete).not.toHaveBeenCalled()

    prismaMock.expenseComment.findFirst.mockResolvedValue(null)
    await expect(
      caller().expenses.comments.delete({
        groupId,
        expenseId: 'other-expense',
        commentId: 'comment-1',
      }),
    ).rejects.toThrow(/not found/i)
  })
})
