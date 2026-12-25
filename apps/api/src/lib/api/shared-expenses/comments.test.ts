import { beforeEach, describe, expect, it, vi } from 'vitest'

import '../../../test/mocks'
import { prismaMock } from '../../../test/state'
import type * as DeliveryPlanner from '../../notifications/delivery-planner'
import { planActivityNotificationDeliveries } from '../../notifications/delivery-planner'
import { createSharedExpenseComment } from './comments'

vi.mock('../boss', () => ({ getApiBoss: vi.fn(async () => null) }))
vi.mock('../../notifications/delivery-planner', async (importOriginal) => {
  const actual = await importOriginal<typeof DeliveryPlanner>()
  return {
    ...actual,
    planActivityNotificationDeliveries: vi.fn(async () => []),
  }
})
const planDeliveriesMock = vi.mocked(planActivityNotificationDeliveries)

describe('createSharedExpenseComment', () => {
  beforeEach(() => {
    prismaMock.idempotencyRequest.findUnique.mockResolvedValue(null as never)
    prismaMock.idempotencyRequest.create.mockResolvedValue({} as never)
    prismaMock.idempotencyRequest.update.mockResolvedValue({} as never)
    prismaMock.sharedExpense.findUnique.mockResolvedValue({
      id: 'shared-1',
      ledgerId: 'ledger-shared',
      expenseId: 'expense-1',
      createdByAccountId: 'account-alice',
      ledger: { id: 'ledger-shared', currency: '$', currencyCode: 'USD' },
    } as never)
    prismaMock.sharedExpenseParticipant.findFirst.mockResolvedValue({
      id: 'sp-alice',
      ledgerParticipantId: 'lp-alice',
    } as never)
    prismaMock.expense.findUnique.mockResolvedValue({
      title: 'Dinner',
    } as never)
    prismaMock.expenseComment.create.mockResolvedValue({
      id: 'comment-1',
      authorAccountId: 'account-alice',
      authorName: 'Alice',
      authorAccount: { image: null },
      text: 'Bring the receipt.',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    } as never)
    prismaMock.activity.create.mockResolvedValue({
      id: 'act-comment',
      time: new Date('2026-01-01T00:00:00Z'),
    } as never)
  })

  it('writes a shared comment feed activity and plans a shared-expense event', async () => {
    const result = await createSharedExpenseComment({
      sharedExpenseId: 'shared-1',
      requestId: crypto.randomUUID(),
      body: 'Bring the receipt.',
      accountId: 'account-alice',
      accountName: 'Alice',
    })

    expect(result.comment).toMatchObject({
      id: 'comment-1',
      body: 'Bring the receipt.',
    })
    expect(prismaMock.activity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        ledgerId: 'ledger-shared',
        type: 'EXPENSE_COMMENTED',
        actorType: 'ACCOUNT',
        actorId: 'account-alice',
        subjectType: 'EXPENSE',
        subjectId: 'expense-1',
        expenseCommentId: 'comment-1',
        data: {
          kind: 'expense_comment',
          commentId: 'comment-1',
          expenseTitle: 'Dinner',
          authorName: 'Alice',
          excerpt: 'Bring the receipt.',
        },
      }),
    })
    expect(planDeliveriesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({
          activityId: 'act-comment',
          type: 'EXPENSE_COMMENTED',
          groupId: '',
          sharedExpenseId: 'shared-1',
          actor: { type: 'ACCOUNT', id: 'account-alice' },
          subject: { type: 'EXPENSE', id: 'expense-1' },
        }),
      }),
    )
  })
})
