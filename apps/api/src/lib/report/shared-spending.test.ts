import { describe, expect, it } from 'vitest'

import '../../test/mocks'
import { prismaMock } from '../../test/state'
import {
  loadSharedSpendingForGroup,
  mapSharedSpendingToGroupExpenses,
  sharedParticipantFallbacks,
  type SharedSpendingActiveMember,
  type SharedSpendingRecord,
} from './shared-spending'

const activePair: SharedSpendingActiveMember[] = [
  { accountId: 'acct-a', groupLedgerParticipantId: 'lp-a' },
  { accountId: 'acct-b', groupLedgerParticipantId: 'lp-b' },
]

function participant(
  ledgerParticipantId: string,
  accountId: string | null,
  overrides: {
    removedAt?: Date | null
    pendingFriendGroupId?: string | null
    name?: string
  } = {},
) {
  return {
    ledgerParticipantId,
    accountId,
    removedAt: overrides.removedAt ?? null,
    pendingFriendGroupId: overrides.pendingFriendGroupId ?? null,
    account: accountId
      ? {
          id: accountId,
          name: overrides.name ?? accountId,
          image: null,
        }
      : null,
    ledgerParticipant: {
      displayName: overrides.name ?? null,
    },
  }
}

function sharedRow(
  overrides: {
    id?: string
    expenseId?: string | null
    ledger?: { currency: string; currencyCode: string | null }
    participants?: ReturnType<typeof participant>[]
    paidBy?: Array<{ ledgerParticipantId: string; shares: number }>
    paidFor?: Array<{ ledgerParticipantId: string; shares: number }>
    amount?: number
    fxSnapshots?: unknown
  } = {},
) {
  const amount = overrides.amount ?? 3000
  const id = overrides.id ?? 'shared-1'
  const expenseId =
    overrides.expenseId === undefined ? `expense-${id}` : overrides.expenseId
  return {
    id,
    expenseId,
    fxSnapshots: overrides.fxSnapshots ?? null,
    ledger: overrides.ledger ?? { currency: '$', currencyCode: 'USD' },
    participants: overrides.participants ?? [
      participant('sp-a', 'acct-a', { name: 'Alice' }),
      participant('sp-b', 'acct-b', { name: 'Bob' }),
    ],
    expense:
      expenseId == null
        ? null
        : {
            id: expenseId,
            ledgerId: 'ledger-shared',
            title: 'Shared dinner',
            amount,
            createdAt: new Date('2026-07-01T10:00:00.000Z'),
            expenseDate: new Date('2026-07-01T00:00:00.000Z'),
            expenseTimeZone: 'UTC',
            categoryId: 'food',
            splitMode: 'EVENLY',
            paidBySplitMode: 'BY_AMOUNT',
            originalAmount: null,
            originalCurrency: null,
            conversionRate: null,
            conversionSource: null,
            paidByList: overrides.paidBy ?? [
              { ledgerParticipantId: 'sp-a', shares: amount },
            ],
            paidFor: overrides.paidFor ?? [
              { ledgerParticipantId: 'sp-a', shares: 1 },
              { ledgerParticipantId: 'sp-b', shares: 1 },
            ],
            items: [],
            itemizedRemainder: null,
          },
  }
}

async function loadForActivePair(rows: unknown[]) {
  prismaMock.sharedExpense.findMany.mockResolvedValue(rows as never)
  return loadSharedSpendingForGroup({
    groupId: 'grp-pair',
    groupType: 'FRIEND',
    ledger: { currency: '$', currencyCode: 'USD' },
    viewerAccountId: 'acct-a',
    activeMembers: activePair,
  })
}

describe('loadSharedSpendingForGroup', () => {
  it('loads canonical shared expenses for the active pair and computes the viewer share', async () => {
    const result = await loadForActivePair([sharedRow()])

    expect(result.records).toHaveLength(1)
    expect(result.records[0]).toMatchObject({
      groupId: 'grp-pair',
      sharedExpenseId: 'shared-1',
      expenseId: 'expense-shared-1',
      viewerAccountId: 'acct-a',
      viewerSharedParticipantId: 'sp-a',
      viewerShare: 1500,
      viewerPaid: 3000,
      activeParticipantAccountIds: ['acct-a', 'acct-b'],
    })
  })

  it('ignores drafts, excluded ids, non-pair expenses, and removed participants', async () => {
    const result = await loadForActivePair([
      sharedRow({ id: 'draft', expenseId: null }),
      sharedRow({
        id: 'outsider',
        participants: [
          participant('sp-a', 'acct-a'),
          participant('sp-c', 'acct-c'),
        ],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-c', shares: 1 },
        ],
      }),
      sharedRow({
        id: 'removed-viewer',
        participants: [
          participant('sp-a', 'acct-a', { removedAt: new Date() }),
          participant('sp-b', 'acct-b'),
        ],
      }),
      sharedRow(),
      sharedRow(),
    ])

    expect(result.records.map((record) => record.sharedExpenseId)).toEqual([
      'shared-1',
    ])
    const excluded = await loadSharedSpendingForGroup({
      groupId: 'grp-pair',
      groupType: 'FRIEND',
      ledger: { currency: '$', currencyCode: 'USD' },
      viewerAccountId: 'acct-a',
      activeMembers: activePair,
      excludeExpenseIds: ['expense-shared-1'],
    })
    expect(excluded.records).toEqual([])
  })

  it('loads pending-invite shared expenses for the sole active inviter', async () => {
    const result = await loadSharedSpendingForGroup({
      groupId: 'grp-pending',
      groupType: 'FRIEND',
      ledger: { currency: '$', currencyCode: 'USD' },
      viewerAccountId: 'acct-a',
      activeMembers: [
        { accountId: 'acct-a', groupLedgerParticipantId: 'lp-a' },
      ],
    })
    expect(result.records).toHaveLength(0)

    const pendingRow = sharedRow({
      participants: [
        participant('sp-a', 'acct-a'),
        participant('sp-pending', null, {
          pendingFriendGroupId: 'grp-pending',
          name: 'Invited friend',
        }),
      ],
      paidFor: [
        { ledgerParticipantId: 'sp-a', shares: 1 },
        { ledgerParticipantId: 'sp-pending', shares: 1 },
      ],
    })
    prismaMock.sharedExpense.findMany.mockResolvedValue([pendingRow] as never)
    const pending = await loadSharedSpendingForGroup({
      groupId: 'grp-pending',
      groupType: 'FRIEND',
      ledger: { currency: '$', currencyCode: 'USD' },
      viewerAccountId: 'acct-a',
      activeMembers: [
        { accountId: 'acct-a', groupLedgerParticipantId: 'lp-a' },
      ],
    })
    expect(pending.records).toHaveLength(1)
    expect(pending.records[0]?.viewerShare).toBe(1500)
  })

  it('returns nothing for non-friend or undefined group types, or inactive viewers, without querying', async () => {
    await expect(
      loadSharedSpendingForGroup({
        groupId: 'grp-block',
        groupType: 'GROUP',
        ledger: { currency: '$', currencyCode: 'USD' },
        viewerAccountId: 'acct-a',
        activeMembers: activePair,
      }),
    ).resolves.toMatchObject({ records: [] })
    await expect(
      loadSharedSpendingForGroup({
        groupId: 'grp-undefined',
        groupType: undefined,
        ledger: { currency: '$', currencyCode: 'USD' },
        viewerAccountId: 'acct-a',
        activeMembers: activePair,
      }),
    ).resolves.toMatchObject({ records: [] })
    await expect(
      loadSharedSpendingForGroup({
        groupId: 'grp-pair',
        groupType: 'FRIEND',
        ledger: { currency: '$', currencyCode: 'USD' },
        viewerAccountId: 'acct-outsider',
        activeMembers: activePair,
      }),
    ).resolves.toMatchObject({ records: [] })
    expect(prismaMock.sharedExpense.findMany).not.toHaveBeenCalled()
  })

  it('scopes the database query to the active peer or pending participant', async () => {
    await loadForActivePair([sharedRow()])
    const pairQuery = prismaMock.sharedExpense.findMany.mock.calls.at(-1)?.[0]
    expect(pairQuery?.where).toMatchObject({
      expenseId: { not: null },
      AND: expect.arrayContaining([
        {
          participants: {
            some: { accountId: 'acct-a', removedAt: null },
          },
        },
        {
          participants: {
            some: {
              accountId: { in: ['acct-b'] },
              removedAt: null,
            },
          },
        },
      ]),
    })

    prismaMock.sharedExpense.findMany.mockResolvedValue([] as never)
    await loadSharedSpendingForGroup({
      groupId: 'grp-pending',
      groupType: 'FRIEND',
      ledger: { currency: '$', currencyCode: 'USD' },
      viewerAccountId: 'acct-a',
      activeMembers: [
        { accountId: 'acct-a', groupLedgerParticipantId: 'lp-a' },
      ],
    })
    const pendingQuery =
      prismaMock.sharedExpense.findMany.mock.calls.at(-1)?.[0]
    expect(pendingQuery?.where).toMatchObject({
      expenseId: { not: null },
      AND: expect.arrayContaining([
        {
          participants: {
            some: { accountId: 'acct-a', removedAt: null },
          },
        },
        {
          participants: {
            some: {
              pendingFriendGroupId: 'grp-pending',
              removedAt: null,
            },
          },
        },
      ]),
    })
  })

  it('keeps signed shared refund amounts and viewer shares end to end', async () => {
    const result = await loadForActivePair([
      sharedRow({ id: 'shared-refund', amount: -3000 }),
    ])

    expect(result.records).toHaveLength(1)
    expect(result.records[0]).toMatchObject({
      sharedExpenseId: 'shared-refund',
      viewerShare: -1500,
      viewerPaid: -3000,
    })
    expect(result.records[0]?.expense.amount).toBe(-3000)
  })
})

describe('mapSharedSpendingToGroupExpenses', () => {
  async function recordFor(row: unknown): Promise<SharedSpendingRecord> {
    const result = await loadForActivePair([row])
    return result.records[0]!
  }

  it('maps shared participants onto group ledger participants in the same currency', async () => {
    const record = await recordFor(sharedRow())
    const rows = mapSharedSpendingToGroupExpenses({
      records: [record],
      activeMembers: activePair,
      groupLedger: { currency: '$', currencyCode: 'USD' },
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: 'shared-1',
      sharedExpenseId: 'shared-1',
      amount: 3000,
      splitMode: 'EVENLY',
      paidByList: [{ ledgerParticipantId: 'lp-a', shares: 3000 }],
      paidFor: [
        { ledgerParticipantId: 'lp-a', shares: 1 },
        { ledgerParticipantId: 'lp-b', shares: 1 },
      ],
    })
    expect(rows[0]?.displayOriginalAmount).toBeUndefined()
  })

  it('uses frozen FX snapshots for mixed-currency rows and skips rows lacking one', async () => {
    const eurLedger = { currency: '€', currencyCode: 'EUR' }
    const noSnapshot = await recordFor(
      sharedRow({ ledger: eurLedger, id: 'shared-eur' }),
    )
    expect(
      mapSharedSpendingToGroupExpenses({
        records: [noSnapshot],
        activeMembers: activePair,
        groupLedger: { currency: '$', currencyCode: 'USD' },
      }),
    ).toEqual([])

    const withSnapshot = await recordFor(
      sharedRow({
        ledger: eurLedger,
        id: 'shared-eur-converted',
        fxSnapshots: {
          version: 1,
          snapshots: [
            {
              from: eurLedger,
              to: { currency: '$', currencyCode: 'USD' },
              rate: 2,
              source: 'CUSTOM',
              lookupDate: '2026-07-01',
              asOfDate: '2026-07-01',
            },
          ],
        },
      }),
    )
    const rows = mapSharedSpendingToGroupExpenses({
      records: [withSnapshot],
      activeMembers: activePair,
      groupLedger: { currency: '$', currencyCode: 'USD' },
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: 'shared-eur-converted',
      amount: 6000,
      splitMode: 'BY_SHARES',
      paidBySplitMode: 'BY_SHARES',
      paidByList: [{ ledgerParticipantId: 'lp-a', shares: 6000 }],
      paidFor: [
        { ledgerParticipantId: 'lp-a', shares: 3000 },
        { ledgerParticipantId: 'lp-b', shares: 3000 },
      ],
      displayOriginalAmount: 3000,
      displayOriginalCurrency: 'EUR',
      displayConversionRate: 2,
      displayConversionSource: 'CUSTOM',
    })
  })

  it('preserves signed refund amounts and shares when mapping currencies', async () => {
    const sameCurrency = await recordFor(
      sharedRow({ id: 'shared-refund', amount: -3000 }),
    )
    const sameRows = mapSharedSpendingToGroupExpenses({
      records: [sameCurrency],
      activeMembers: activePair,
      groupLedger: { currency: '$', currencyCode: 'USD' },
    })
    expect(sameRows).toHaveLength(1)
    expect(sameRows[0]).toMatchObject({
      id: 'shared-refund',
      amount: -3000,
      paidByList: [{ ledgerParticipantId: 'lp-a', shares: -3000 }],
      paidFor: [
        { ledgerParticipantId: 'lp-a', shares: 1 },
        { ledgerParticipantId: 'lp-b', shares: 1 },
      ],
    })

    const eurLedger = { currency: '€', currencyCode: 'EUR' }
    const convertedRefund = await recordFor(
      sharedRow({
        id: 'shared-refund-eur',
        amount: -3000,
        ledger: eurLedger,
        fxSnapshots: {
          version: 1,
          snapshots: [
            {
              from: eurLedger,
              to: { currency: '$', currencyCode: 'USD' },
              rate: 2,
              source: 'CUSTOM',
              lookupDate: '2026-07-01',
              asOfDate: '2026-07-01',
            },
          ],
        },
      }),
    )
    const convertedRows = mapSharedSpendingToGroupExpenses({
      records: [convertedRefund],
      activeMembers: activePair,
      groupLedger: { currency: '$', currencyCode: 'USD' },
    })
    expect(convertedRows).toHaveLength(1)
    expect(convertedRows[0]).toMatchObject({
      id: 'shared-refund-eur',
      amount: -6000,
      paidByList: [{ ledgerParticipantId: 'lp-a', shares: -6000 }],
      paidFor: [
        { ledgerParticipantId: 'lp-a', shares: -3000 },
        { ledgerParticipantId: 'lp-b', shares: -3000 },
      ],
      displayOriginalAmount: -3000,
      displayOriginalCurrency: 'EUR',
      displayConversionRate: 2,
    })
  })

  it('keeps third-party participants addressable and dedupes excluded/native ids', async () => {
    const record = await recordFor(
      sharedRow({
        participants: [
          participant('sp-a', 'acct-a', { name: 'Alice' }),
          participant('sp-b', 'acct-b', { name: 'Bob' }),
          participant('sp-c', 'acct-c', { name: 'Carol' }),
        ],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-b', shares: 1 },
          { ledgerParticipantId: 'sp-c', shares: 1 },
        ],
      }),
    )
    const mapped = mapSharedSpendingToGroupExpenses({
      records: [record, record],
      activeMembers: activePair,
      groupLedger: { currency: '$', currencyCode: 'USD' },
    })
    expect(mapped).toHaveLength(1)
    expect(
      mapped[0]?.paidFor.map((share) => share.ledgerParticipantId).sort(),
    ).toEqual(['lp-a', 'lp-b', 'sp-c'])
    expect(
      mapSharedSpendingToGroupExpenses({
        records: [record],
        activeMembers: activePair,
        groupLedger: { currency: '$', currencyCode: 'USD' },
        excludeExpenseIds: ['shared-1'],
      }),
    ).toEqual([])
  })
})

describe('sharedParticipantFallbacks', () => {
  const pendingMember: SharedSpendingActiveMember[] = [
    { accountId: 'acct-a', groupLedgerParticipantId: 'lp-a' },
  ]

  async function pendingRecord(displayName: string) {
    prismaMock.sharedExpense.findMany.mockResolvedValue([
      sharedRow({
        participants: [
          participant('sp-a', 'acct-a'),
          participant('sp-pending', null, {
            pendingFriendGroupId: 'grp-pending',
            name: displayName,
          }),
        ],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-pending', shares: 1 },
        ],
      }),
    ] as never)
    const result = await loadSharedSpendingForGroup({
      groupId: 'grp-pending',
      groupType: 'FRIEND',
      ledger: { currency: '$', currencyCode: 'USD' },
      viewerAccountId: 'acct-a',
      activeMembers: pendingMember,
    })
    return result.records[0]!
  }

  it('replaces legacy pending invite emails with the public label', async () => {
    const legacyEmail = 'legacy-report@test.example'
    const record = await pendingRecord(legacyEmail)
    const fallbacks = sharedParticipantFallbacks(
      [record],
      pendingMember,
      new Map([
        [
          'grp-pending',
          { name: 'Pending invite', invitationEmail: legacyEmail },
        ],
      ]),
    )

    expect(fallbacks.get('sp-pending')).toMatchObject({
      name: 'Pending invite',
      account: null,
      removed: false,
    })
    expect(JSON.stringify([...fallbacks.values()])).not.toContain(legacyEmail)
  })

  it('preserves explicit pending labels over legacy invite emails', async () => {
    const legacyEmail = 'legacy-labeled-report@test.example'
    const record = await pendingRecord(legacyEmail)
    const fallbacks = sharedParticipantFallbacks(
      [record],
      pendingMember,
      new Map([
        [
          'grp-pending',
          { name: 'Invited friend', invitationEmail: legacyEmail },
        ],
      ]),
    )

    expect(fallbacks.get('sp-pending')).toMatchObject({
      name: 'Invited friend',
      account: null,
      removed: false,
    })
    expect(JSON.stringify([...fallbacks.values()])).not.toContain(legacyEmail)
  })
})
