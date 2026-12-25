import { describe, expect, it } from 'vitest'

import {
  planSharedExpenseParticipantChange,
  type ParticipantAllocationExpense,
  type ParticipantAllocationParticipant,
  type PlannedAddedParticipant,
  type ParticipantReallocation,
} from './participant-reallocation'

function participant(
  id: string,
  name: string,
  overrides: Partial<ParticipantAllocationParticipant> = {},
): ParticipantAllocationParticipant {
  return {
    ledgerParticipantId: id,
    sharedExpenseParticipantId: `sep-${id}`,
    accountId: `acct-${id}`,
    pendingFriendGroupId: null,
    removedAt: null,
    name,
    image: null,
    ...overrides,
  }
}

function addedParticipant(
  friendGroupId: string,
  ledgerParticipantId: string,
  name: string,
  overrides: Partial<PlannedAddedParticipant> = {},
): PlannedAddedParticipant {
  return {
    friendGroupId,
    ledgerParticipantId,
    sharedExpenseParticipantId: `sep-${ledgerParticipantId}`,
    accountId: `acct-${ledgerParticipantId}`,
    pendingFriendGroupId: null,
    name,
    image: null,
    pending: false,
    revive: false,
    ...overrides,
  }
}

function noReallocation(
  overrides: Partial<ParticipantReallocation> = {},
): ParticipantReallocation {
  return {
    paidBy: [],
    paidFor: [],
    includeAddedInPaidFor: false,
    ...overrides,
  }
}

function flatExpense(
  overrides: Partial<ParticipantAllocationExpense> = {},
): ParticipantAllocationExpense {
  return {
    id: 'shared-1',
    amount: 3000,
    originalAmount: null,
    splitMode: 'BY_AMOUNT',
    paidBySplitMode: 'BY_AMOUNT',
    paidByList: [{ ledgerParticipantId: 'lp-b', shares: 3000 }],
    paidFor: [
      { ledgerParticipantId: 'lp-a', shares: 1000 },
      { ledgerParticipantId: 'lp-b', shares: 1000 },
      { ledgerParticipantId: 'lp-c', shares: 1000 },
    ],
    items: [],
    itemizedRemainder: null,
    ...overrides,
  }
}

const baseParticipants = [
  participant('lp-a', 'Alex'),
  participant('lp-b', 'Sam'),
  participant('lp-c', 'Jo'),
]

describe('planSharedExpenseParticipantChange', () => {
  it('guards removing a payer or assigned participant until both sides are explicitly reallocated', () => {
    const blocked = planSharedExpenseParticipantChange({
      expense: flatExpense(),
      participants: baseParticipants,
      removeParticipantIds: ['lp-b'],
      added: [],
      reallocation: noReallocation(),
      creatorParticipantId: 'lp-a',
    })

    expect(blocked.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'paidByReallocationRequired',
          participantId: 'lp-b',
          side: 'paidBy',
        }),
        expect.objectContaining({
          code: 'paidForReallocationRequired',
          participantId: 'lp-b',
          side: 'paidFor',
        }),
      ]),
    )
    expect(blocked.allocation).toBeNull()
  })

  it('preserves remaining paid amounts and shares while redistributing a removed payer and payee', () => {
    const result = planSharedExpenseParticipantChange({
      expense: flatExpense(),
      participants: baseParticipants,
      removeParticipantIds: ['lp-b'],
      added: [],
      reallocation: noReallocation({
        paidBy: [
          {
            fromParticipantId: 'lp-b',
            to: [
              { kind: 'participant', id: 'lp-a' },
              { kind: 'participant', id: 'lp-c' },
            ],
          },
        ],
        paidFor: [
          {
            fromParticipantId: 'lp-b',
            to: [
              { kind: 'participant', id: 'lp-a' },
              { kind: 'participant', id: 'lp-c' },
            ],
          },
        ],
      }),
      creatorParticipantId: 'lp-a',
    })

    expect(result.blockers).toEqual([])
    expect(result.finalParticipants.map((p) => p.ledgerParticipantId)).toEqual([
      'lp-a',
      'lp-c',
    ])
    expect(result.allocation?.paidByList).toEqual([
      { ledgerParticipantId: 'lp-a', shares: 1500 },
      { ledgerParticipantId: 'lp-c', shares: 1500 },
    ])
    expect(result.allocation?.paidForList).toEqual([
      { ledgerParticipantId: 'lp-a', shares: 1500 },
      { ledgerParticipantId: 'lp-c', shares: 1500 },
    ])
  })

  it('adds new participants to weighted splits with an equal share while preserving existing ratios', () => {
    const result = planSharedExpenseParticipantChange({
      expense: flatExpense({
        splitMode: 'BY_PERCENTAGE',
        paidBySplitMode: 'BY_PERCENTAGE',
        paidByList: [{ ledgerParticipantId: 'lp-b', shares: 10000 }],
        paidFor: [
          { ledgerParticipantId: 'lp-a', shares: 5000 },
          { ledgerParticipantId: 'lp-b', shares: 2500 },
          { ledgerParticipantId: 'lp-c', shares: 2500 },
        ],
      }),
      participants: baseParticipants,
      removeParticipantIds: [],
      added: [addedParticipant('grp-d', 'lp-d', 'Dana')],
      reallocation: noReallocation({ includeAddedInPaidFor: true }),
      creatorParticipantId: 'lp-a',
    })

    expect(result.blockers).toEqual([])
    expect(result.allocation?.paidForList).toEqual([
      { ledgerParticipantId: 'lp-a', shares: 3750 },
      { ledgerParticipantId: 'lp-b', shares: 1875 },
      { ledgerParticipantId: 'lp-c', shares: 1875 },
      { ledgerParticipantId: 'lp-d', shares: 2500 },
    ])
    expect(result.allocation?.paidByList).toEqual([
      { ledgerParticipantId: 'lp-b', shares: 10000 },
    ])
  })

  it('leaves allocations untouched when adding a participant without including them in the split', () => {
    const result = planSharedExpenseParticipantChange({
      expense: flatExpense(),
      participants: baseParticipants,
      removeParticipantIds: [],
      added: [addedParticipant('grp-d', 'lp-d', 'Dana')],
      reallocation: noReallocation(),
      creatorParticipantId: 'lp-a',
    })

    expect(result.blockers).toEqual([])
    expect(result.allocation?.paidForList).toEqual([
      { ledgerParticipantId: 'lp-a', shares: 1000 },
      { ledgerParticipantId: 'lp-b', shares: 1000 },
      { ledgerParticipantId: 'lp-c', shares: 1000 },
    ])
    expect(result.allocation?.paidByList).toEqual([
      { ledgerParticipantId: 'lp-b', shares: 3000 },
    ])
    expect(
      result.finalParticipants.map((p) => p.ledgerParticipantId),
    ).toContain('lp-d')
  })

  it('requires explicit targets for evenly-included participants and supports adding new ones', () => {
    const blocked = planSharedExpenseParticipantChange({
      expense: flatExpense({
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ ledgerParticipantId: 'lp-a', shares: 1 }],
        paidFor: [
          { ledgerParticipantId: 'lp-a', shares: 1 },
          { ledgerParticipantId: 'lp-b', shares: 1 },
          { ledgerParticipantId: 'lp-c', shares: 1 },
        ],
      }),
      participants: baseParticipants,
      removeParticipantIds: ['lp-c'],
      added: [],
      reallocation: noReallocation(),
      creatorParticipantId: 'lp-a',
    })
    expect(blocked.blockers).toEqual([
      expect.objectContaining({
        code: 'paidForReallocationRequired',
        participantId: 'lp-c',
      }),
    ])

    const result = planSharedExpenseParticipantChange({
      expense: flatExpense({
        splitMode: 'EVENLY',
        paidBySplitMode: 'EVENLY',
        paidByList: [{ ledgerParticipantId: 'lp-a', shares: 1 }],
        paidFor: [
          { ledgerParticipantId: 'lp-a', shares: 1 },
          { ledgerParticipantId: 'lp-b', shares: 1 },
          { ledgerParticipantId: 'lp-c', shares: 1 },
        ],
      }),
      participants: baseParticipants,
      removeParticipantIds: ['lp-c'],
      added: [addedParticipant('grp-d', 'lp-d', 'Dana')],
      reallocation: noReallocation({
        paidFor: [
          {
            fromParticipantId: 'lp-c',
            to: [{ kind: 'participant', id: 'lp-b' }],
          },
        ],
        includeAddedInPaidFor: true,
      }),
      creatorParticipantId: 'lp-a',
    })
    expect(result.blockers).toEqual([])
    expect(result.allocation?.paidForList).toEqual([
      { ledgerParticipantId: 'lp-a', shares: 1 },
      { ledgerParticipantId: 'lp-b', shares: 1 },
      { ledgerParticipantId: 'lp-d', shares: 1 },
    ])
  })

  it('supports adding a new participant as a redistribution target by friend group', () => {
    const result = planSharedExpenseParticipantChange({
      expense: flatExpense({
        splitMode: 'BY_AMOUNT',
        paidBySplitMode: 'BY_AMOUNT',
        paidByList: [{ ledgerParticipantId: 'lp-b', shares: 3000 }],
        paidFor: [
          { ledgerParticipantId: 'lp-a', shares: 1000 },
          { ledgerParticipantId: 'lp-b', shares: 1000 },
          { ledgerParticipantId: 'lp-c', shares: 1000 },
        ],
      }),
      participants: baseParticipants,
      removeParticipantIds: ['lp-b'],
      added: [addedParticipant('grp-d', 'lp-d', 'Dana')],
      reallocation: noReallocation({
        paidBy: [
          {
            fromParticipantId: 'lp-b',
            to: [{ kind: 'friendGroup', id: 'grp-d' }],
          },
        ],
        paidFor: [
          {
            fromParticipantId: 'lp-b',
            to: [
              { kind: 'participant', id: 'lp-a' },
              { kind: 'friendGroup', id: 'grp-d' },
            ],
          },
        ],
      }),
      creatorParticipantId: 'lp-a',
    })

    expect(result.blockers).toEqual([])
    expect(result.allocation?.paidByList).toEqual([
      { ledgerParticipantId: 'lp-d', shares: 3000 },
    ])
    expect(result.allocation?.paidForList).toEqual([
      { ledgerParticipantId: 'lp-a', shares: 1500 },
      { ledgerParticipantId: 'lp-c', shares: 1000 },
      { ledgerParticipantId: 'lp-d', shares: 500 },
    ])
  })

  it('blocks removing the creator, removing the last participant, and invalid redistribution targets', () => {
    const creatorBlocked = planSharedExpenseParticipantChange({
      expense: flatExpense(),
      participants: baseParticipants,
      removeParticipantIds: ['lp-a'],
      added: [],
      reallocation: noReallocation({
        paidFor: [
          {
            fromParticipantId: 'lp-a',
            to: [{ kind: 'participant', id: 'lp-b' }],
          },
        ],
      }),
      creatorParticipantId: 'lp-a',
    })
    expect(creatorBlocked.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'cannotRemoveCreator' }),
      ]),
    )

    const lastBlocked = planSharedExpenseParticipantChange({
      expense: flatExpense(),
      participants: baseParticipants,
      removeParticipantIds: ['lp-b', 'lp-c'],
      added: [],
      reallocation: noReallocation({
        paidBy: [
          {
            fromParticipantId: 'lp-b',
            to: [{ kind: 'participant', id: 'lp-a' }],
          },
        ],
        paidFor: [
          {
            fromParticipantId: 'lp-b',
            to: [{ kind: 'participant', id: 'lp-a' }],
          },
          {
            fromParticipantId: 'lp-c',
            to: [{ kind: 'participant', id: 'lp-a' }],
          },
        ],
      }),
      creatorParticipantId: 'lp-a',
    })
    expect(lastBlocked.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'cannotRemoveLastParticipant' }),
      ]),
    )

    const invalidTarget = planSharedExpenseParticipantChange({
      expense: flatExpense(),
      participants: baseParticipants,
      removeParticipantIds: ['lp-b'],
      added: [],
      reallocation: noReallocation({
        paidBy: [
          {
            fromParticipantId: 'lp-b',
            to: [{ kind: 'participant', id: 'lp-b' }],
          },
        ],
        paidFor: [
          {
            fromParticipantId: 'lp-b',
            to: [{ kind: 'participant', id: 'lp-a' }],
          },
        ],
      }),
      creatorParticipantId: 'lp-a',
    })
    expect(invalidTarget.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'invalidReallocationTarget',
          side: 'paidBy',
        }),
      ]),
    )
  })

  it('reallocates itemized item and remainder weights and recomputes paidFor accurately', () => {
    const itemized: ParticipantAllocationExpense = {
      id: 'shared-itemized',
      amount: 3000,
      originalAmount: null,
      splitMode: 'ITEMIZED',
      paidBySplitMode: 'BY_AMOUNT',
      paidByList: [{ ledgerParticipantId: 'lp-a', shares: 3000 }],
      paidFor: [
        { ledgerParticipantId: 'lp-a', shares: 1000 },
        { ledgerParticipantId: 'lp-b', shares: 1000 },
        { ledgerParticipantId: 'lp-c', shares: 1000 },
      ],
      items: [
        {
          id: 'item-1',
          title: 'Pizza',
          unitPrice: 2000,
          quantity: 1000,
          amount: 2000,
          splitMode: 'BY_AMOUNT',
          paidFor: [
            { ledgerParticipantId: 'lp-a', shares: 1000 },
            { ledgerParticipantId: 'lp-b', shares: 1000 },
          ],
        },
      ],
      itemizedRemainder: {
        splitMode: 'EVENLY',
        allocationMode: 'CUSTOM',
        paidFor: [
          { ledgerParticipantId: 'lp-a', shares: 1 },
          { ledgerParticipantId: 'lp-b', shares: 1 },
          { ledgerParticipantId: 'lp-c', shares: 1 },
        ],
      },
    }

    const result = planSharedExpenseParticipantChange({
      expense: itemized,
      participants: baseParticipants,
      removeParticipantIds: ['lp-b'],
      added: [],
      reallocation: noReallocation({
        paidFor: [
          {
            fromParticipantId: 'lp-b',
            to: [{ kind: 'participant', id: 'lp-c' }],
          },
        ],
      }),
      creatorParticipantId: 'lp-a',
    })

    expect(result.blockers).toEqual([])
    expect(result.allocation?.items[0]?.paidFor).toEqual([
      { ledgerParticipantId: 'lp-a', shares: 1000 },
      { ledgerParticipantId: 'lp-c', shares: 1000 },
    ])
    expect(result.allocation?.itemizedRemainder?.paidFor).toEqual([
      { ledgerParticipantId: 'lp-a', shares: 1 },
      { ledgerParticipantId: 'lp-c', shares: 1 },
    ])
    expect(result.allocation?.paidForList).toEqual([
      { ledgerParticipantId: 'lp-a', shares: 1500 },
      { ledgerParticipantId: 'lp-c', shares: 1500 },
    ])
  })
})
