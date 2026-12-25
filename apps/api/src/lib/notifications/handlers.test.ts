import { beforeEach, describe, expect, it } from 'vitest'

import { NotificationCategory } from '@spliit/domain/notifications'

import '../../test/mocks'
import { prismaMock } from '../../test/state'
import { buildExpenseCommentActivityData } from '../api/activity-payloads'
import { ExpenseActivityHandler } from './handlers'
import type { ActivityNotificationEvent } from './types'

function event(
  overrides: Partial<ActivityNotificationEvent> = {},
): ActivityNotificationEvent {
  return {
    activityId: 'activity-1',
    type: 'EXPENSE_CREATED',
    groupId: 'group-1',
    actor: { type: 'ACCOUNT', id: 'account-alice' },
    subject: { type: 'EXPENSE', id: 'expense-1' },
    data: { kind: 'expense', title: 'Dinner' },
    occurredAt: new Date('2026-07-22T00:00:00Z'),
    ...overrides,
  }
}

describe('ExpenseActivityHandler recurring recipients', () => {
  beforeEach(() => {
    prismaMock.expense.findUnique.mockResolvedValue({
      paidByList: [{ ledgerParticipantId: 'lp-bob', shares: 100 }],
      paidFor: [{ ledgerParticipantId: 'lp-bob', shares: 100 }],
      items: [],
      itemizedRemainder: null,
    } as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      { groupMember: { accountId: 'account-bob', status: 'ACTIVE' } },
    ] as never)
  })

  it('continues excluding the actor for ordinary expense creation', async () => {
    const intents = await new ExpenseActivityHandler().buildIntents(event())
    expect(intents.map((intent) => intent.recipientAccountId)).toEqual([
      'account-bob',
    ])
    expect(prismaMock.groupMember.findFirst).not.toHaveBeenCalled()
  })

  it('includes an active original creator for recurring creation', async () => {
    prismaMock.groupMember.findFirst.mockResolvedValue({
      accountId: 'account-alice',
    } as never)

    const intents = await new ExpenseActivityHandler().buildIntents(
      event({
        type: 'RECURRING_EXPENSE_CREATED',
        includeActorAsRecipient: true,
      }),
    )

    expect(intents.map((intent) => intent.recipientAccountId)).toEqual([
      'account-bob',
      'account-alice',
    ])
    expect(
      intents.every(
        (intent) =>
          intent.category === NotificationCategory.RECURRING_EXPENSE_CREATED,
      ),
    ).toBe(true)
  })

  it('does not include a creator who is no longer an active member', async () => {
    prismaMock.groupMember.findFirst.mockResolvedValue(null)

    const intents = await new ExpenseActivityHandler().buildIntents(
      event({
        type: 'RECURRING_EXPENSE_CREATED',
        includeActorAsRecipient: true,
      }),
    )

    expect(intents.map((intent) => intent.recipientAccountId)).toEqual([
      'account-bob',
    ])
  })

  it('unions active expense participants and previous comment authors', async () => {
    prismaMock.expenseComment.findMany.mockResolvedValue([
      { authorAccountId: 'account-carol' },
      { authorAccountId: 'account-bob' },
      { authorAccountId: null },
    ] as never)
    prismaMock.groupMember.findMany.mockResolvedValue([
      { accountId: 'account-carol' },
      { accountId: 'account-bob' },
    ] as never)

    const intents = await new ExpenseActivityHandler().buildIntents(
      event({
        type: 'EXPENSE_COMMENTED',
        data: {
          kind: 'expense_comment',
          commentId: 'comment-1',
          expenseTitle: 'Dinner',
          authorName: 'Alice',
          excerpt: 'Looks good',
        },
      }),
    )

    expect(intents.map((intent) => intent.recipientAccountId)).toEqual([
      'account-bob',
      'account-carol',
    ])
    expect(intents[0]?.category).toBe(NotificationCategory.EXPENSE_COMMENT)
  })

  it('scopes shared-expense comments to active participants only', async () => {
    // Rows are intentionally noisy (removed, pending/no-account, duplicate,
    // and the actor) so the test proves the shared participant scope filters
    // them instead of trusting the store alone. Non-participant commenters and
    // expense rows must never widen the recipient scope either.
    prismaMock.sharedExpenseParticipant.findMany.mockResolvedValue([
      { accountId: 'account-alice', removedAt: null },
      { accountId: 'account-bob', removedAt: null },
      { accountId: 'account-bob', removedAt: null },
      { accountId: 'account-removed', removedAt: new Date() },
      { accountId: null, removedAt: null },
      { accountId: 'account-carol', removedAt: null },
    ] as never)
    prismaMock.expenseComment.findMany.mockResolvedValue([
      { authorAccountId: 'account-outsider' },
    ] as never)
    prismaMock.ledgerParticipant.findMany.mockResolvedValue([
      { groupMember: { accountId: 'account-outsider', status: 'ACTIVE' } },
    ] as never)

    const intents = await new ExpenseActivityHandler().buildIntents(
      event({
        groupId: '',
        sharedExpenseId: 'shared-1',
        type: 'EXPENSE_COMMENTED',
        actor: { type: 'ACCOUNT', id: 'account-alice' },
        data: {
          kind: 'expense_comment',
          commentId: 'comment-1',
          expenseTitle: 'Dinner',
          authorName: 'Alice',
          excerpt: 'Looks good',
        },
      }),
    )

    expect(intents.map((intent) => intent.recipientAccountId)).toEqual([
      'account-bob',
      'account-carol',
    ])
    expect(intents[0]?.category).toBe(NotificationCategory.EXPENSE_COMMENT)
  })
})

describe('buildExpenseCommentActivityData snapshot', () => {
  it('keeps the typed snapshot fields and bounds the excerpt', () => {
    const payload = buildExpenseCommentActivityData({
      commentId: 'comment-1',
      expenseTitle: 'Dinner',
      authorName: 'Alice',
      excerpt: `${'x'.repeat(160)}ignored`,
    })

    expect(payload).toEqual({
      kind: 'expense_comment',
      commentId: 'comment-1',
      expenseTitle: 'Dinner',
      authorName: 'Alice',
      excerpt: 'x'.repeat(160),
    })
  })
})
