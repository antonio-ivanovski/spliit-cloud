import { beforeEach, describe, expect, it } from 'vitest'

import '../../../test/mocks'
import { prismaMock } from '../../../test/state'
import { getSharedExpenseActivities } from './activity'

function sharedExpenseRow() {
  return {
    id: 'shared-1',
    ledgerId: 'ledger-shared',
    expenseId: 'expense-1',
    createdByAccountId: 'account-alice',
    ledger: { id: 'ledger-shared', currency: '$', currencyCode: 'USD' },
  }
}

describe('getSharedExpenseActivities', () => {
  beforeEach(() => {
    prismaMock.sharedExpense.findUnique.mockResolvedValue(
      sharedExpenseRow() as never,
    )
  })

  it('rejects non-participants without reading ledger activities', async () => {
    prismaMock.sharedExpenseParticipant.findFirst.mockResolvedValue(null)

    await expect(
      getSharedExpenseActivities({
        sharedExpenseId: 'shared-1',
        accountId: 'account-outsider',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(prismaMock.activity.findMany).not.toHaveBeenCalled()
  })

  it('returns parsed activities for an active participant', async () => {
    prismaMock.sharedExpenseParticipant.findFirst.mockResolvedValue({
      id: 'sp-1',
      ledgerParticipantId: 'lp-alice',
    } as never)
    prismaMock.activity.findMany.mockResolvedValue([
      {
        id: 'act-1',
        ledgerId: 'ledger-shared',
        time: new Date('2026-01-01T00:00:00Z'),
        type: 'EXPENSE_CREATED',
        actorType: 'ACCOUNT',
        actorId: 'account-alice',
        subjectType: null,
        subjectId: null,
        data: { kind: 'expense', title: 'Dinner' },
        expenseCommentId: null,
        visibleInGroupFeed: true,
      },
    ] as never)
    prismaMock.user.findMany.mockResolvedValue([
      { id: 'account-alice', name: 'Alice' },
    ] as never)

    const activities = await getSharedExpenseActivities({
      sharedExpenseId: 'shared-1',
      accountId: 'account-alice',
    })

    expect(activities).toHaveLength(1)
    expect(activities[0]).toMatchObject({
      id: 'act-1',
      actorName: 'Alice',
      data: { kind: 'expense', title: 'Dinner' },
      expense: null,
    })
    expect(prismaMock.activity.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ledgerId: 'ledger-shared', visibleInGroupFeed: true },
      }),
    )
  })
})
