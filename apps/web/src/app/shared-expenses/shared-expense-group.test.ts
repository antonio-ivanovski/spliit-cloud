import { describe, expect, it } from 'vitest'

import { buildSharedExpenseGroup } from './shared-expense-group'
import type { SharedExpenseDetails } from './shared-expense-group'

function sharedExpense(
  overrides?: Partial<SharedExpenseDetails>,
): SharedExpenseDetails {
  return {
    id: 'shared-1',
    ledgerId: 'ledger-1',
    expenseId: null,
    currency: '$',
    currencyCode: 'USD',
    createdByAccountId: 'me',
    isDraft: true,
    canEdit: true,
    canDelete: true,
    fxSnapshots: [],
    participants: [
      {
        id: 'lp-1',
        accountId: 'me',
        name: 'Alex',
        image: 'https://example.com/alex.png',
        removed: false,
        pending: false,
      },
      {
        id: 'lp-2',
        accountId: 'peer',
        name: 'Sam',
        image: null,
        removed: false,
        pending: false,
      },
    ],
    expense: null,
    activities: [],
    ...overrides,
  }
}

describe('buildSharedExpenseGroup', () => {
  it('adapts ledger, currency and participants for ExpenseForm', () => {
    const group = buildSharedExpenseGroup(sharedExpense())

    expect(group.id).toBe('shared-1')
    expect(group.ledgerId).toBe('ledger-1')
    expect(group.currency).toBe('$')
    expect(group.currencyCode).toBe('USD')
    expect(group.defaultEntryCurrencyCode).toBe('USD')
    expect(group.defaultSettlementView).toBe('SIMPLIFIED')
    expect(group.participants).toEqual([
      {
        id: 'lp-1',
        name: 'Alex',
        account: {
          id: 'me',
          name: 'Alex',
          image: 'https://example.com/alex.png',
        },
        pending: false,
        pendingFriendGroupId: null,
        unlinked: false,
        removed: false,
        canAssign: true,
      },
      {
        id: 'lp-2',
        name: 'Sam',
        account: {
          id: 'peer',
          name: 'Sam',
          image: null,
        },
        pending: false,
        pendingFriendGroupId: null,
        unlinked: false,
        removed: false,
        canAssign: true,
      },
    ])
  })

  it('marks account-less participants as unlinked with no account identity', () => {
    const group = buildSharedExpenseGroup(
      sharedExpense({
        participants: [
          {
            id: 'lp-3',
            accountId: null,
            name: 'Deleted member',
            image: null,
            removed: true,
            pending: false,
          },
        ],
      }),
    )

    expect(group.participants[0]).toMatchObject({
      id: 'lp-3',
      name: 'Deleted member',
      account: null,
      unlinked: true,
      removed: true,
      canAssign: false,
    })
  })

  it('preserves pending invitee identity and keeps active pending invitees assignable', () => {
    const group = buildSharedExpenseGroup(
      sharedExpense({
        participants: [
          {
            id: 'lp-pending',
            accountId: null,
            name: 'Invited friend',
            image: null,
            removed: false,
            pending: true,
            pendingFriendGroupId: 'pending-group-1',
          },
          {
            id: 'lp-removed-pending',
            accountId: null,
            name: 'Former invitee',
            image: null,
            removed: true,
            pending: true,
            pendingFriendGroupId: 'pending-group-2',
          },
        ],
      }),
    )

    expect(group.participants).toEqual([
      {
        id: 'lp-pending',
        name: 'Invited friend',
        account: null,
        pending: true,
        pendingFriendGroupId: 'pending-group-1',
        unlinked: false,
        removed: false,
        canAssign: true,
      },
      {
        id: 'lp-removed-pending',
        name: 'Former invitee',
        account: null,
        pending: true,
        pendingFriendGroupId: 'pending-group-2',
        unlinked: false,
        removed: true,
        canAssign: false,
      },
    ])
  })

  it('keeps removed participants assignable only when stored on the expense rows', () => {
    const storedExpense = {
      paidByList: [{ ledgerParticipantId: 'lp-stored', shares: 1000 }],
      paidFor: [{ ledgerParticipantId: 'lp-stored', shares: 1000 }],
      items: [],
      itemizedRemainder: null,
    } as unknown as NonNullable<SharedExpenseDetails['expense']>
    const group = buildSharedExpenseGroup(
      sharedExpense({
        expense: storedExpense,
        participants: [
          {
            id: 'lp-active',
            accountId: 'me',
            name: 'Alex',
            image: null,
            removed: false,
            pending: false,
          },
          {
            id: 'lp-stored',
            accountId: 'removed-account',
            name: 'Former member',
            image: null,
            removed: true,
            pending: false,
          },
          {
            id: 'lp-unused',
            accountId: 'gone-account',
            name: 'Gone member',
            image: null,
            removed: true,
            pending: false,
          },
        ],
      }),
    )

    const byId = new Map(group.participants.map((p) => [p.id, p]))
    expect(byId.get('lp-active')).toMatchObject({
      removed: false,
      canAssign: true,
    })
    expect(byId.get('lp-stored')).toMatchObject({
      removed: true,
      canAssign: true,
    })
    expect(byId.get('lp-unused')).toMatchObject({
      removed: true,
      canAssign: false,
    })
  })
})
