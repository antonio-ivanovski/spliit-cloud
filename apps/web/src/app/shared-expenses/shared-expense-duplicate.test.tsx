import { beforeEach, describe, expect, it } from 'vitest'

import type { SharedExpensePayload } from './shared-expense-duplicate'
import {
  buildDuplicatedSharedExpense,
  clearSharedExpenseDuplicateDraft,
  draftNeedsFreshParticipants,
  readSharedExpenseDuplicateDraft,
  resolveDuplicateDraftFriends,
  writeSharedExpenseDuplicateDraft,
} from './shared-expense-duplicate'
import { mapSharedParticipantIds } from './shared-participant-identity'

const sourceParticipants = [
  {
    id: 'old-alex',
    accountId: 'acct-alex',
    name: 'Alex',
    image: null,
    removed: false,
    pending: false,
  },
  {
    id: 'old-sam',
    accountId: 'acct-sam',
    name: 'Sam',
    image: null,
    removed: false,
    pending: false,
  },
  {
    id: 'old-pending',
    accountId: null,
    name: 'Pat',
    image: null,
    removed: false,
    pending: true,
    pendingFriendGroupId: 'fg-pending',
  },
  {
    id: 'old-removed',
    accountId: 'acct-gone',
    name: 'Gone',
    image: null,
    removed: true,
    pending: false,
  },
]

const draftParticipants = [
  { id: 'new-alex', accountId: 'acct-alex', name: 'Alex', pending: false },
  { id: 'new-sam', accountId: 'acct-sam', name: 'Sam', pending: false },
  {
    id: 'new-pending',
    accountId: null,
    name: 'Pat',
    pending: true,
    pendingFriendGroupId: 'fg-pending',
  },
]

function sourceExpense(): SharedExpensePayload {
  return {
    id: 'shared-source',
    version: 4,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    title: 'Weekend trip',
    amount: 4000,
    expenseDate: new Date('2026-02-01T12:00:00.000Z'),
    expenseTimeZone: 'UTC',
    categoryId: 'general',
    category: { id: 'general', grouping: 'Uncategorized', name: 'General' },
    splitMode: 'ITEMIZED',
    paidBySplitMode: 'BY_AMOUNT',
    originalAmount: null,
    originalCurrency: null,
    conversionRate: null,
    conversionSource: null,
    originType: null,
    recurrenceSequence: null,
    permissions: { canEdit: true, canDelete: true, canManageRecurrence: false },
    notes: 'Keep this note',
    documents: [
      {
        id: 'doc-1',
        url: 'https://example.com/receipt.jpg',
        fileName: 'receipt.jpg',
        contentType: 'image/jpeg',
        width: 100,
        height: 100,
      },
    ],
    paidByList: [{ ledgerParticipantId: 'old-alex', shares: 4000 }],
    paidFor: [
      { ledgerParticipantId: 'old-alex', shares: 1500 },
      { ledgerParticipantId: 'old-sam', shares: 2000 },
      { ledgerParticipantId: 'old-pending', shares: 500 },
    ],
    items: [
      {
        id: 'old-item',
        title: 'Taxi',
        unitPrice: 2000,
        quantity: 1000,
        amount: 2000,
        splitMode: 'BY_AMOUNT',
        paidFor: [
          { ledgerParticipantId: 'old-sam', shares: 2000 },
          { ledgerParticipantId: 'old-pending', shares: 0 },
        ],
      },
    ],
    itemizedRemainder: {
      splitMode: 'BY_AMOUNT',
      allocationMode: 'CUSTOM',
      paidFor: [
        { ledgerParticipantId: 'old-alex', shares: 1500 },
        { ledgerParticipantId: 'old-sam', shares: 500 },
      ],
    },
    recurringSeriesId: null,
    recurringSeries: null,
    recurrence: null,
    previousExpenseId: 'old-prev',
    nextExpenseId: 'old-next',
  } as unknown as SharedExpensePayload
}

beforeEach(() => {
  window.sessionStorage.clear()
  clearSharedExpenseDuplicateDraft()
})

describe('buildDuplicatedSharedExpense', () => {
  it('remaps every participant reference and drops receipts and recurrence links', () => {
    const duplicated = buildDuplicatedSharedExpense({
      sourceExpense: sourceExpense(),
      sourceParticipants,
      draftId: 'shared-draft-new',
      draftParticipants,
    })

    expect(duplicated).not.toBeNull()
    expect(duplicated!.participantIdMap).toEqual(
      new Map([
        ['old-alex', 'new-alex'],
        ['old-sam', 'new-sam'],
        ['old-pending', 'new-pending'],
      ]),
    )
    const expense = duplicated!.expense
    expect(expense.id).toBe('shared-draft-new')
    expect(expense.version).toBe(1)
    expect(expense.documents).toEqual([])
    expect(expense.notes).toBe('Keep this note')
    expect(expense.recurrence).toBeNull()
    expect(expense.recurrenceSequence).toBeNull()
    expect(expense.recurringSeriesId).toBeNull()
    expect(expense.recurringSeries).toBeNull()
    expect(expense.previousExpenseId).toBeNull()
    expect(expense.nextExpenseId).toBeNull()
    expect(expense.paidByList).toEqual([
      { ledgerParticipantId: 'new-alex', shares: 4000 },
    ])
    expect(expense.paidFor).toEqual([
      { ledgerParticipantId: 'new-alex', shares: 1500 },
      { ledgerParticipantId: 'new-sam', shares: 2000 },
      { ledgerParticipantId: 'new-pending', shares: 500 },
    ])
    expect(expense.items[0]!.paidFor).toEqual([
      { ledgerParticipantId: 'new-sam', shares: 2000 },
      { ledgerParticipantId: 'new-pending', shares: 0 },
    ])
    expect(expense.items[0]!.id).not.toBe('old-item')
    expect(expense.itemizedRemainder?.paidFor).toEqual([
      { ledgerParticipantId: 'new-alex', shares: 1500 },
      { ledgerParticipantId: 'new-sam', shares: 500 },
    ])
    expect(JSON.stringify(expense)).not.toContain('old-')
  })

  it('fails closed instead of reallocating rows for an unmapped removed participant', () => {
    const source = {
      ...sourceExpense(),
      splitMode: 'BY_PERCENTAGE',
      paidFor: [
        { ledgerParticipantId: 'old-alex', shares: 5000 },
        { ledgerParticipantId: 'old-sam', shares: 3000 },
        { ledgerParticipantId: 'old-removed', shares: 2000 },
      ],
      itemizedRemainder: null,
      items: [],
    } as SharedExpensePayload
    const duplicated = buildDuplicatedSharedExpense({
      sourceExpense: source,
      sourceParticipants,
      draftId: 'shared-draft-new',
      draftParticipants,
    })

    expect(duplicated).toBeNull()
  })

  it('maps same-named pending friends by pendingFriendGroupId only', () => {
    const sourceWithSameNames = [
      {
        id: 'old-alex',
        accountId: 'acct-alex',
        name: 'Alex',
        image: null,
        removed: false,
        pending: false,
      },
      {
        id: 'old-sam-1',
        accountId: null,
        name: 'Sam',
        image: null,
        removed: false,
        pending: true,
        pendingFriendGroupId: 'fg-sam-1',
      },
      {
        id: 'old-sam-2',
        accountId: null,
        name: 'Sam',
        image: null,
        removed: false,
        pending: true,
        pendingFriendGroupId: 'fg-sam-2',
      },
    ]
    const draftWithSwappedSameNames = [
      { id: 'new-alex', accountId: 'acct-alex', name: 'Alex', pending: false },
      {
        id: 'new-sam-2',
        accountId: null,
        name: 'Sam',
        pending: true,
        pendingFriendGroupId: 'fg-sam-2',
      },
      {
        id: 'new-sam-1',
        accountId: null,
        name: 'Sam',
        pending: true,
        pendingFriendGroupId: 'fg-sam-1',
      },
    ]
    const source = {
      ...sourceExpense(),
      amount: 3000,
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ ledgerParticipantId: 'old-alex', shares: 3000 }],
      paidFor: [
        { ledgerParticipantId: 'old-sam-1', shares: 1 },
        { ledgerParticipantId: 'old-sam-2', shares: 1 },
      ],
      items: [],
      itemizedRemainder: null,
    } as SharedExpensePayload
    const duplicated = buildDuplicatedSharedExpense({
      sourceExpense: source,
      sourceParticipants: sourceWithSameNames,
      draftId: 'shared-draft-new',
      draftParticipants: draftWithSwappedSameNames,
    })

    expect(duplicated?.participantIdMap).toEqual(
      new Map([
        ['old-alex', 'new-alex'],
        ['old-sam-1', 'new-sam-1'],
        ['old-sam-2', 'new-sam-2'],
      ]),
    )
    expect(duplicated?.expense.paidFor).toEqual([
      { ledgerParticipantId: 'new-sam-1', shares: 1 },
      { ledgerParticipantId: 'new-sam-2', shares: 1 },
    ])
  })

  it('fails closed when a pending identity is missing, even with matching names', () => {
    const sourceWithMissingPending = [
      sourceParticipants[0]!,
      {
        id: 'old-sam-no-id',
        accountId: null,
        name: 'Sam',
        image: null,
        removed: false,
        pending: true,
        pendingFriendGroupId: null,
      },
    ]
    const draftWithNamedPending = [
      { id: 'new-alex', accountId: 'acct-alex', name: 'Alex', pending: false },
      {
        id: 'new-sam',
        accountId: null,
        name: 'Sam',
        pending: true,
        pendingFriendGroupId: 'fg-sam-1',
      },
    ]

    expect(
      resolveDuplicateDraftFriends({
        participants: sourceWithMissingPending,
        currentAccountId: 'acct-alex',
      }),
    ).toBeNull()
    expect(
      mapSharedParticipantIds(sourceWithMissingPending, draftWithNamedPending),
    ).toBeNull()
    const source = {
      ...sourceExpense(),
      splitMode: 'EVENLY',
      paidFor: [
        { ledgerParticipantId: 'old-alex', shares: 1 },
        { ledgerParticipantId: 'old-sam-no-id', shares: 1 },
      ],
      items: [],
      itemizedRemainder: null,
    } as SharedExpensePayload
    expect(
      buildDuplicatedSharedExpense({
        sourceExpense: source,
        sourceParticipants: sourceWithMissingPending,
        draftId: 'shared-draft-new',
        draftParticipants: draftWithNamedPending,
      }),
    ).toBeNull()
  })
})

describe('resolveDuplicateDraftFriends', () => {
  it('selects active friends by account id or pending friend group and skips self/removed', () => {
    const selection = resolveDuplicateDraftFriends({
      participants: sourceParticipants,
      currentAccountId: 'acct-alex',
    })

    expect(selection).toEqual({
      friendAccountIds: ['acct-sam'],
      friendGroupIds: ['fg-pending'],
    })
  })

  it('returns null when an account-less participant has no pendingFriendGroupId', () => {
    expect(
      resolveDuplicateDraftFriends({
        participants: [
          sourceParticipants[0]!,
          {
            id: 'old-unlinked',
            accountId: null,
            name: 'Pat',
            image: null,
            removed: false,
            pending: true,
            pendingFriendGroupId: null,
          },
        ],
        currentAccountId: 'acct-alex',
      }),
    ).toBeNull()
  })
})

describe('draftNeedsFreshParticipants', () => {
  it('requests fresh draft details when pendingFriendGroupId is missing from startDraft', () => {
    expect(
      draftNeedsFreshParticipants({
        sourceParticipants,
        draftParticipants: [
          { id: 'new-alex', accountId: 'acct-alex', name: 'Alex' },
          { id: 'new-sam', accountId: 'acct-sam', name: 'Sam' },
          { id: 'new-pending', accountId: null, name: 'Pat', pending: true },
        ],
      }),
    ).toBe(true)
    expect(
      draftNeedsFreshParticipants({
        sourceParticipants,
        draftParticipants,
      }),
    ).toBe(false)
  })
})

describe('duplicate draft storage', () => {
  it('round-trips account-scoped draft clones and clears only the targeted account', () => {
    const duplicated = buildDuplicatedSharedExpense({
      sourceExpense: sourceExpense(),
      sourceParticipants,
      draftId: 'shared-draft-new',
      draftParticipants,
    })!
    const otherAccountExpense = {
      ...duplicated.expense,
      id: 'other-draft',
      title: 'Other account',
    }
    expect(
      writeSharedExpenseDuplicateDraft(
        'acct-alex',
        'shared-draft-new',
        duplicated.expense,
      ),
    ).toBe(true)
    expect(
      writeSharedExpenseDuplicateDraft(
        'acct-sam',
        'shared-draft-new',
        otherAccountExpense,
      ),
    ).toBe(true)

    const read = readSharedExpenseDuplicateDraft(
      'acct-alex',
      'shared-draft-new',
    )
    expect(read).toMatchObject({
      id: 'shared-draft-new',
      title: 'Weekend trip',
      documents: [],
    })
    expect(read?.expenseDate).toBeInstanceOf(Date)
    expect(
      readSharedExpenseDuplicateDraft('acct-sam', 'shared-draft-new')?.title,
    ).toBe('Other account')
    expect(
      readSharedExpenseDuplicateDraft('acct-third', 'shared-draft-new'),
    ).toBeNull()

    clearSharedExpenseDuplicateDraft('acct-sam', 'shared-draft-new')
    expect(
      readSharedExpenseDuplicateDraft('acct-sam', 'shared-draft-new'),
    ).toBeNull()
    expect(
      readSharedExpenseDuplicateDraft('acct-alex', 'shared-draft-new')?.title,
    ).toBe('Weekend trip')

    clearSharedExpenseDuplicateDraft('acct-alex')
    expect(
      readSharedExpenseDuplicateDraft('acct-alex', 'shared-draft-new'),
    ).toBeNull()
  })
})
