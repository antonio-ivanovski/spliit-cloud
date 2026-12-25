import { describe, expect, it, vi } from 'vitest'

import type { SharedExpenseRecurrenceTemplate } from '@spliit/domain'

import {
  buildSharedExpenseOccurrenceExpense,
  buildSharedExpenseRecurrenceTemplate,
  deterministicSharedExpenseRecurrenceRequestId,
  mapDraftParticipantsToTemplateKeys,
  type SharedExpenseRecurrenceSource,
} from './template'

function sourceFixture(
  overrides: Partial<SharedExpenseRecurrenceSource> = {},
): SharedExpenseRecurrenceSource {
  return {
    id: 'shared-1',
    createdByAccountId: 'me',
    recurringSeriesId: null,
    recurrenceSequence: null,
    ledger: { currency: '$', currencyCode: 'USD' },
    expense: {
      id: 'shared-1',
      title: 'Dinner',
      categoryId: 'general',
      amount: 1100,
      originalAmount: 1200,
      originalCurrency: 'EUR',
      conversionRate: 0.9167,
      conversionSource: 'EXCHANGE',
      paidBySplitMode: 'BY_AMOUNT',
      splitMode: 'EVENLY',
      notes: 'keep me',
      expenseDate: new Date('2026-01-10T15:00:00.000Z'),
      expenseTimeZone: 'UTC',
      paidByList: [{ ledgerParticipantId: 'lp-self', shares: 1200 }],
      paidFor: [
        { ledgerParticipantId: 'lp-self', shares: 1 },
        { ledgerParticipantId: 'lp-friend', shares: 1 },
      ],
      items: [
        {
          title: 'Starter',
          unitPrice: 500,
          quantity: 1000,
          amount: 500,
          splitMode: 'EVENLY',
          paidFor: [
            { ledgerParticipantId: 'lp-self', shares: 1 },
            { ledgerParticipantId: 'lp-friend', shares: 1 },
          ],
        },
      ],
      itemizedRemainder: null,
    },
    participants: [
      {
        id: 'p-self',
        ledgerParticipantId: 'lp-self',
        accountId: 'me',
        pendingFriendGroupId: null,
        removedAt: null,
        createdAt: new Date('2026-01-10T00:00:00Z'),
      },
      {
        id: 'p-friend',
        ledgerParticipantId: 'lp-friend',
        accountId: null,
        pendingFriendGroupId: 'friend-group-1',
        removedAt: null,
        createdAt: new Date('2026-01-10T00:00:01Z'),
      },
    ],
    ...overrides,
  }
}

const templateFixture: SharedExpenseRecurrenceTemplate = {
  currency: { currency: '$', currencyCode: 'USD' },
  friendGroupIds: ['friend-group-1'],
  title: 'Dinner',
  categoryId: 'general',
  amount: 1200,
  conversionSource: 'EXCHANGE',
  originalCurrency: 'EUR',
  conversionRate: null,
  exactAmount: null,
  isMultiPayer: false,
  paidBySplitMode: 'BY_AMOUNT',
  paidByList: [{ participant: 'self', shares: 1200 }],
  paidFor: [
    { participant: 'self', shares: 1 },
    { participant: 'friend:friend-group-1', shares: 1 },
  ],
  splitMode: 'EVENLY',
  notes: null,
  items: [
    {
      title: 'Starter',
      unitPrice: 500,
      quantity: 1000,
      amount: 500,
      splitMode: 'EVENLY',
      paidFor: [
        { participant: 'self', shares: 1 },
        { participant: 'friend:friend-group-1', shares: 1 },
      ],
    },
  ],
  itemizedRemainder: null,
}

describe('shared expense recurrence template', () => {
  it('snapshots split/payer rows into stable participant keys and omits documents', async () => {
    const template = await buildSharedExpenseRecurrenceTemplate({
      client: {} as never,
      source: sourceFixture(),
      creatorAccountId: 'me',
    })

    expect(template).toMatchObject({
      friendGroupIds: ['friend-group-1'],
      amount: 1200,
      conversionSource: 'EXCHANGE',
      originalCurrency: 'EUR',
      paidByList: [{ participant: 'self', shares: 1200 }],
      paidFor: [
        { participant: 'self', shares: 1 },
        { participant: 'friend:friend-group-1', shares: 1 },
      ],
      notes: 'keep me',
      items: [
        {
          title: 'Starter',
          paidFor: [
            { participant: 'self', shares: 1 },
            { participant: 'friend:friend-group-1', shares: 1 },
          ],
        },
      ],
    })
    expect('documents' in template).toBe(false)
  })

  it('resolves active friend accounts to their friend ledger group id', async () => {
    const client = {
      group: {
        findFirst: vi.fn(async () => ({ id: 'friend-group-active' })),
      },
    } as never
    const source = sourceFixture({
      participants: [
        sourceFixture().participants[0]!,
        {
          id: 'p-friend',
          ledgerParticipantId: 'lp-friend',
          accountId: 'friend-account',
          pendingFriendGroupId: null,
          removedAt: null,
          createdAt: new Date('2026-01-10T00:00:01Z'),
        },
      ],
    })

    const template = await buildSharedExpenseRecurrenceTemplate({
      client,
      source,
      creatorAccountId: 'me',
    })

    expect(template.friendGroupIds).toEqual(['friend-group-active'])
    expect(template.paidFor[1]?.participant).toBe('friend:friend-group-active')
  })

  it('rejects repeating a share that references a removed participant', async () => {
    const base = sourceFixture()
    const source = sourceFixture({
      participants: [
        base.participants[0]!,
        base.participants[1]!,
        {
          id: 'p-removed',
          ledgerParticipantId: 'lp-removed',
          accountId: 'removed-account',
          pendingFriendGroupId: null,
          removedAt: new Date('2026-01-11T00:00:00Z'),
          createdAt: new Date('2026-01-10T00:00:02Z'),
        },
      ],
      expense: {
        ...base.expense!,
        paidFor: [
          { ledgerParticipantId: 'lp-self', shares: 1 },
          { ledgerParticipantId: 'lp-removed', shares: 1 },
        ],
      },
    })

    await expect(
      buildSharedExpenseRecurrenceTemplate({
        client: {} as never,
        source,
        creatorAccountId: 'me',
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
  })

  it('builds a fresh occurrence expense with remapped participants, no receipts and date-relative FX', () => {
    const occurrenceDate = new Date('2026-02-10T15:00:00.000Z')
    const expense = buildSharedExpenseOccurrenceExpense({
      template: templateFixture,
      participantIdsByKey: new Map([
        ['self', 'new-self'],
        ['friend:friend-group-1', 'new-friend'],
      ]),
      expenseDate: occurrenceDate,
      expenseTimeZone: 'America/New_York',
    })

    expect(expense).toMatchObject({
      expenseDate: occurrenceDate,
      expenseTimeZone: 'America/New_York',
      amount: 1200,
      conversion: { type: 'exchange', currency: 'EUR' },
      paidBySplitMode: 'BY_AMOUNT',
      splitMode: 'EVENLY',
      documents: [],
      recurrence: null,
      recurrenceRule: 'NONE',
      paidByList: [{ participant: 'new-self', shares: 1200 }],
      paidFor: [
        { participant: 'new-self', shares: 1 },
        { participant: 'new-friend', shares: 1 },
      ],
      items: [
        {
          title: 'Starter',
          paidFor: [
            { participant: 'new-self', shares: 1 },
            { participant: 'new-friend', shares: 1 },
          ],
        },
      ],
    })
    expect(JSON.stringify(expense)).not.toContain('lp-self')
    expect(JSON.stringify(expense)).not.toContain('lp-friend')
  })

  it('maps fresh draft participants back to stable template keys in selection order', () => {
    const mapped = mapDraftParticipantsToTemplateKeys({
      creatorAccountId: 'me',
      friendGroupIds: ['fg-a', 'fg-pending'],
      participants: [
        { id: 'new-self', accountId: 'me', pending: false },
        { id: 'new-a', accountId: 'friend-a', pending: false },
        { id: 'new-pending', accountId: null, pending: true },
      ],
    })

    expect([...mapped.entries()]).toEqual([
      ['self', 'new-self'],
      ['friend:fg-a', 'new-a'],
      ['friend:fg-pending', 'new-pending'],
    ])
  })

  it('derives stable per-occurrence request ids that change with sequence, date and stage', () => {
    const base = {
      seriesId: 'series-1',
      sequence: 2,
      occurrenceDate: '2026-02-10',
      templateVersion: 1,
      stage: 'draft' as const,
    }
    const first = deterministicSharedExpenseRecurrenceRequestId(base)

    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(deterministicSharedExpenseRecurrenceRequestId(base)).toBe(first)
    expect(
      deterministicSharedExpenseRecurrenceRequestId({
        ...base,
        stage: 'create',
      }),
    ).not.toBe(first)
    expect(
      deterministicSharedExpenseRecurrenceRequestId({ ...base, sequence: 3 }),
    ).not.toBe(first)
    expect(
      deterministicSharedExpenseRecurrenceRequestId({
        ...base,
        occurrenceDate: '2026-02-11',
      }),
    ).not.toBe(first)
  })
})
