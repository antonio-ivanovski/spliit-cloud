import { describe, expect, it } from 'vitest'

import type { NormalizedSource } from '@spliit/domain/import'

import {
  buildSharedExpenseImportRows,
  defaultSelectedSharedExpenseImportRowIds,
  friendTargetLabel,
  getSharedExpenseImportRowIssues,
  mappingChoiceForValue,
  mappingValueForChoice,
  missingMappedSourceParticipantIds,
  parseSharedExpenseImportText,
  requiredSourceParticipantIds,
  selectedRowsPayload,
  sharedExpenseImportDuplicateSignature,
  suggestSharedExpenseImportMappings,
  toParticipantMappingPayload,
  UNMAPPED_PARTICIPANT_VALUE,
  type SharedExpenseImportFriend,
  type SharedExpenseImportRowPayload,
} from './shared-expense-import-model'

const spliitCsv = `"Date","Description","Category","Currency","Cost","Original cost","Original currency","Conversion rate","Is Reimbursement","Split mode","Alex","Bob"
"2026-01-12","Dinner","Dining Out","USD","30.00",,,,"No","Evenly",15.00,-15.00
"2026-01-13","Taxi","Transportation","USD","12.00",,,,"No","Evenly",6.00,-6.00`

const friends: SharedExpenseImportFriend[] = [
  {
    friendGroupId: 'fg-bob',
    accountId: 'bob',
    name: 'Bob',
    image: null,
    currency: '$',
    currencyCode: 'USD',
    pending: false,
  },
  {
    friendGroupId: 'fg-dana',
    accountId: null,
    name: 'Dana',
    image: null,
    currency: '$',
    currencyCode: 'USD',
    pending: true,
  },
  {
    friendGroupId: 'fg-eur',
    accountId: 'eve',
    name: 'Eve',
    image: null,
    currency: '€',
    currencyCode: 'EUR',
    pending: false,
  },
]

async function sourceWithRows(): Promise<{
  source: NormalizedSource
  rows: SharedExpenseImportRowPayload[]
}> {
  const parsed = parseSharedExpenseImportText(spliitCsv)
  if (!parsed.ok) throw new Error(parsed.error)
  const source = parsed.sources[0]!
  return { source, rows: await buildSharedExpenseImportRows(source) }
}

describe('parseSharedExpenseImportText', () => {
  it('detects and parses existing provider CSV exports', async () => {
    const parsed = parseSharedExpenseImportText(spliitCsv)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.provider).toBe('spliit')
    expect(parsed.sources).toHaveLength(1)
    const source = parsed.sources[0]!
    expect(source.participants.map((p) => p.sourceName)).toEqual([
      'Alex',
      'Bob',
    ])
    expect(source.expenses).toHaveLength(2)
  })

  it('reports unsupported or empty files', () => {
    expect(parseSharedExpenseImportText('')).toEqual({
      ok: false,
      error: 'The file is empty.',
    })
    const unsupported = parseSharedExpenseImportText('foo,bar\n1,2')
    expect(unsupported.ok).toBe(false)
    if (!unsupported.ok) expect(unsupported.error).toMatch(/No supported CSV/)
  })

  it('parses Spliit JSON exports', () => {
    const parsed = parseSharedExpenseImportText(
      JSON.stringify({
        id: 'group-json',
        name: 'Trip',
        currency: '€',
        currencyCode: 'EUR',
        participants: [
          { id: 'p1', name: 'Alex' },
          { id: 'p2', name: 'Bob' },
        ],
        expenses: [
          {
            id: 'e1',
            title: 'Dinner',
            amount: 1200,
            paidById: 'p1',
            paidFor: [
              { participantId: 'p1', shares: 1 },
              { participantId: 'p2', shares: 1 },
            ],
            expenseDate: '2026-02-01',
          },
        ],
      }),
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.isJson).toBe(true)
    expect(parsed.sources[0]?.provider).toBe('SPLIIT')
  })
})

describe('buildSharedExpenseImportRows', () => {
  it('creates server rows with stable fingerprints and duplicate occurrences', async () => {
    const { source, rows } = await sourceWithRows()
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      rowNumber: 1,
      title: 'Dinner',
      expenseDate: '2026-01-12',
      expenseTimeZone: 'UTC',
      amount: 3000,
      currency: 'USD',
      category: 'dining-out',
      paidBySplitMode: 'BY_AMOUNT',
    })
    for (const row of rows) {
      expect(row.source.baseFingerprint).toMatch(/^[0-9a-f]{64}$/)
      expect(row.source.originFingerprint).toMatch(/^[0-9a-f]{64}$/)
      expect(row.rowId).toContain(row.source.originFingerprint.slice(0, 12))
      expect(row.paidBy.length).toBeGreaterThan(0)
      expect(row.paidFor.length).toBeGreaterThan(0)
    }

    const duplicatedSource: NormalizedSource = {
      ...source,
      expenses: [source.expenses[0]!, source.expenses[0]!],
    }
    const duplicated = await buildSharedExpenseImportRows(duplicatedSource)
    expect(duplicated).toHaveLength(2)
    expect(duplicated[0]!.source.baseFingerprint).toBe(
      duplicated[1]!.source.baseFingerprint,
    )
    expect(duplicated[0]!.source.originFingerprint).not.toBe(
      duplicated[1]!.source.originFingerprint,
    )
    expect(duplicated[0]!.rowId).not.toBe(duplicated[1]!.rowId)
  })
})

describe('shared expense import mapping helpers', () => {
  it('suggests self, active, and pending friend mappings by exact name', async () => {
    const { source } = await sourceWithRows()
    const participants = [
      ...source.participants,
      { sourceId: 'p-dana', sourceName: 'dana' },
      { sourceId: 'p-unknown', sourceName: 'Unknown' },
    ]
    const suggestions = suggestSharedExpenseImportMappings({
      participants,
      friends,
      currentAccountName: 'alex',
    })
    expect(suggestions).toEqual({
      [source.participants[0]!.sourceId]: { mode: 'SELF' },
      [source.participants[1]!.sourceId]: {
        mode: 'FRIEND',
        friendGroupId: 'fg-bob',
      },
      'p-dana': { mode: 'FRIEND', friendGroupId: 'fg-dana' },
    })
    expect(friendTargetLabel(friends[1]!)).toBe('Dana (USD)')
  })

  it('uses an explicit mapping sentinel and reports missing mappings for selected rows', async () => {
    const { source, rows } = await sourceWithRows()
    expect(mappingValueForChoice(null)).toBe(UNMAPPED_PARTICIPANT_VALUE)
    expect(mappingChoiceForValue(UNMAPPED_PARTICIPANT_VALUE)).toBeNull()
    expect(mappingChoiceForValue('SELF')).toEqual({ mode: 'SELF' })
    expect(mappingChoiceForValue('FRIEND:fg-bob')).toEqual({
      mode: 'FRIEND',
      friendGroupId: 'fg-bob',
    })

    const selected = new Set([rows[0]!.rowId])
    expect(requiredSourceParticipantIds(rows, selected)).toEqual(
      new Set([
        ...rows[0]!.paidBy.map((row) => row.sourceParticipantId),
        ...rows[0]!.paidFor.map((row) => row.sourceParticipantId),
      ]),
    )
    const suggestions = suggestSharedExpenseImportMappings({
      participants: source.participants,
      friends,
      currentAccountName: 'Alex',
    })
    expect(
      missingMappedSourceParticipantIds({
        rows,
        selectedRowIds: selected,
        mappings: suggestions,
      }),
    ).toEqual([])
    expect(
      missingMappedSourceParticipantIds({
        rows,
        selectedRowIds: selected,
        mappings: {},
      }),
    ).toHaveLength(source.participants.length)
    expect(
      toParticipantMappingPayload({
        participants: source.participants,
        mappings: suggestions,
        requiredIds: requiredSourceParticipantIds(rows, selected),
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mode: 'SELF' }),
        expect.objectContaining({
          mode: 'FRIEND',
          friendGroupId: 'fg-bob',
        }),
      ]),
    )
  })

  it('marks settlement rows unselected by default and builds selected payload with approvals', async () => {
    const { source, rows } = await sourceWithRows()
    expect(defaultSelectedSharedExpenseImportRowIds(rows)).toEqual(
      new Set(rows.map((row) => row.rowId)),
    )
    const settlementRow: SharedExpenseImportRowPayload = {
      ...rows[0]!,
      rowId: 'settlement-row',
      category: 'settlement',
    }
    expect(
      defaultSelectedSharedExpenseImportRowIds([rows[0]!, settlementRow]),
    ).toEqual(new Set([rows[0]!.rowId]))

    const payload = selectedRowsPayload({
      rows: [rows[0]!, rows[1]!],
      selectedRowIds: new Set([rows[0]!.rowId, rows[1]!.rowId]),
      approvedDuplicateKeysByRowId: new Map([
        [rows[0]!.rowId, ['CURRENT_FILE:row-0']],
      ]),
    })
    expect(payload[0]?.approvedDuplicateKeys).toEqual(['CURRENT_FILE:row-0'])
    expect(payload[1]?.approvedDuplicateKeys).toBeUndefined()

    const signatureA = sharedExpenseImportDuplicateSignature({
      rows,
      selectedRowIds: new Set([rows[0]!.rowId, rows[1]!.rowId]),
      mappings: { [source.participants[0]!.sourceId]: { mode: 'SELF' } },
    })
    const signatureB = sharedExpenseImportDuplicateSignature({
      rows,
      selectedRowIds: new Set([rows[0]!.rowId]),
      mappings: { [source.participants[0]!.sourceId]: { mode: 'SELF' } },
    })
    expect(signatureA).not.toBe(signatureB)
  })
})

describe('getSharedExpenseImportRowIssues', () => {
  it('accepts rows mapped to self and a pending friend in the same currency', async () => {
    const { source, rows } = await sourceWithRows()
    const row = rows[0]!
    const mappings = {
      [source.participants[0]!.sourceId]: { mode: 'SELF' as const },
      [source.participants[1]!.sourceId]: {
        mode: 'FRIEND' as const,
        friendGroupId: 'fg-bob',
      },
    }
    expect(getSharedExpenseImportRowIssues({ row, mappings, friends })).toEqual(
      [],
    )

    const pendingRow: SharedExpenseImportRowPayload = {
      ...row,
      paidFor: [
        { sourceParticipantId: source.participants[0]!.sourceId, shares: 1500 },
        { sourceParticipantId: 'p-dana', shares: 1500 },
      ],
    }
    expect(
      getSharedExpenseImportRowIssues({
        row: pendingRow,
        mappings: {
          ...mappings,
          'p-dana': { mode: 'FRIEND', friendGroupId: 'fg-dana' },
        },
        friends,
      }),
    ).toEqual([])
  })

  it('accepts signed refund rows with a negative payer share', async () => {
    const { source, rows } = await sourceWithRows()
    const row = rows[0]!
    const selfId = source.participants[0]!.sourceId
    const friendId = source.participants[1]!.sourceId
    const refund: SharedExpenseImportRowPayload = {
      ...row,
      title: 'Refund',
      amount: -6000,
      category: 'income',
      splitMode: 'EVENLY',
      paidBySplitMode: 'BY_AMOUNT',
      paidBy: [{ sourceParticipantId: selfId, shares: -6000 }],
      paidFor: [
        { sourceParticipantId: selfId, shares: 1 },
        { sourceParticipantId: friendId, shares: 1 },
      ],
    }
    expect(defaultSelectedSharedExpenseImportRowIds([refund])).toEqual(
      new Set([refund.rowId]),
    )
    expect(
      getSharedExpenseImportRowIssues({
        row: refund,
        mappings: {
          [selfId]: { mode: 'SELF' },
          [friendId]: { mode: 'FRIEND', friendGroupId: 'fg-bob' },
        },
        friends,
      }),
    ).toEqual([])
  })

  it('reports currency, mapping, friend, and split issues', async () => {
    const { source, rows } = await sourceWithRows()
    const row = rows[0]!
    const selfId = source.participants[0]!.sourceId
    const friendId = source.participants[1]!.sourceId
    const baseMappings = {
      [selfId]: { mode: 'SELF' as const },
      [friendId]: { mode: 'FRIEND' as const, friendGroupId: 'fg-bob' },
    }
    expect(
      getSharedExpenseImportRowIssues({
        row: { ...row, currency: 'EUR' },
        mappings: baseMappings,
        friends,
      }),
    ).toEqual([])
    expect(
      getSharedExpenseImportRowIssues({
        row: { ...row, currency: 'ZZZ' },
        mappings: baseMappings,
        friends,
      }).map((issue) => issue.code),
    ).toContain('currencyMismatch')

    expect(
      getSharedExpenseImportRowIssues({
        row,
        mappings: { [selfId]: { mode: 'SELF' } },
        friends,
      }).map((issue) => issue.code),
    ).toEqual(expect.arrayContaining(['unmappedParticipant', 'noFriend']))

    expect(
      getSharedExpenseImportRowIssues({
        row: { ...row, category: 'settlement', amount: 0 },
        mappings: baseMappings,
        friends,
      }).map((issue) => issue.code),
    ).toEqual(expect.arrayContaining(['settlementCategory', 'invalidAmount']))

    expect(
      getSharedExpenseImportRowIssues({
        row: {
          ...row,
          splitMode: 'BY_AMOUNT',
          paidFor: [{ sourceParticipantId: friendId, shares: 2999 }],
        },
        mappings: baseMappings,
        friends,
      }).map((issue) => issue.code),
    ).toContain('invalidShares')
  })
})
