import { describe, expect, it, vi } from 'vitest'

import type { SharedExpenseClient } from './access'
import type { SharedExpenseFxSnapshot } from './fx'
import {
  assertFriendSharedSwapStateUnchanged,
  buildFriendSharedSwapSnapshotPlans,
  loadFriendLedgerSharedSwapState,
  planFriendSharedSwapRedenomination,
  sharedSwapRateSourceForPair,
  sharedSwapInputId,
  type FriendLedgerSharedProjection,
} from './swap'

const usd = { currency: '$', currencyCode: 'USD' }
const eur = { currency: '€', currencyCode: 'EUR' }
const gbp = { currency: '£', currencyCode: 'GBP' }
const createdAt = new Date('2024-05-01T12:00:00.000Z')

function expenseRow(
  overrides: {
    amount?: number
    paidBy?: Array<{ ledgerParticipantId: string; shares: number }>
    paidFor?: Array<{ ledgerParticipantId: string; shares: number }>
    originalCurrency?: string | null
    originalAmount?: number | null
    conversionRate?: number | null
    conversionSource?: 'EXCHANGE' | 'CUSTOM' | 'EXACT' | null
  } = {},
) {
  const amount = overrides.amount ?? 1000
  return {
    id: 'exp-1',
    ledgerId: 'ledger-shared',
    amount,
    createdAt,
    expenseDate: createdAt,
    expenseTimeZone: 'UTC',
    categoryId: 'general',
    splitMode: 'EVENLY' as const,
    paidBySplitMode: 'BY_AMOUNT' as const,
    originalAmount: overrides.originalAmount ?? null,
    originalCurrency: overrides.originalCurrency ?? null,
    conversionRate: overrides.conversionRate ?? null,
    conversionSource: overrides.conversionSource ?? null,
    paidByList: overrides.paidBy ?? [
      { ledgerParticipantId: 'sp-a', shares: amount },
    ],
    paidFor: overrides.paidFor ?? [
      { ledgerParticipantId: 'sp-a', shares: 1 },
      { ledgerParticipantId: 'sp-b', shares: 1 },
    ],
    items: [],
    itemizedRemainder: null,
    version: 2,
  }
}

function sharedRow(
  overrides: {
    id?: string
    updatedAt?: Date
    ledger?: { currency: string; currencyCode: string | null }
    fxSnapshots?: unknown
    participants?: Array<{
      ledgerParticipantId: string
      accountId: string | null
      removedAt: Date | null
      pendingFriendGroupId?: string | null
    }>
    expense?: ReturnType<typeof expenseRow>
  } = {},
) {
  return {
    id: overrides.id ?? 'shared-1',
    updatedAt: overrides.updatedAt ?? createdAt,
    ledger: overrides.ledger ?? usd,
    fxSnapshots: overrides.fxSnapshots ?? null,
    participants: overrides.participants ?? [
      {
        ledgerParticipantId: 'sp-a',
        accountId: 'acct-a',
        removedAt: null,
        pendingFriendGroupId: null,
      },
      {
        ledgerParticipantId: 'sp-b',
        accountId: 'acct-b',
        removedAt: null,
        pendingFriendGroupId: null,
      },
    ],
    expense: overrides.expense ?? expenseRow(),
  }
}

function activeGroup(overrides: Record<string, unknown> = {}) {
  return {
    id: 'grp-pair',
    groupType: 'FRIEND',
    friendPairKey: 'acct-a:acct-b',
    ledger: usd,
    members: [
      {
        accountId: 'acct-a',
        ledgerParticipant: { id: 'pair-lp-a' },
      },
      {
        accountId: 'acct-b',
        ledgerParticipant: { id: 'pair-lp-b' },
      },
    ],
    invitations: [],
    ...overrides,
  }
}

function pendingGroup(overrides: Record<string, unknown> = {}) {
  return {
    id: 'grp-pending',
    groupType: 'FRIEND',
    friendPairKey: null,
    ledger: gbp,
    members: [
      {
        accountId: 'acct-a',
        ledgerParticipant: { id: 'pending-lp-a' },
      },
    ],
    invitations: [{ ledgerParticipantId: 'pending-lp-p' }],
    ...overrides,
  }
}

function fakeClient(args: { group: unknown; sharedExpenses: unknown[] }) {
  const groupFindUnique = vi.fn(async () => args.group)
  const sharedFindMany = vi.fn(async () => args.sharedExpenses)
  return {
    client: {
      group: { findUnique: groupFindUnique },
      sharedExpense: { findMany: sharedFindMany },
    } as unknown as SharedExpenseClient,
    groupFindUnique,
    sharedFindMany,
  }
}

function projection(
  overrides: Partial<FriendLedgerSharedProjection> = {},
): FriendLedgerSharedProjection {
  return {
    sharedExpenseId: 'shared-1',
    expenseId: 'exp-1',
    expenseVersion: 2,
    expenseDate: new Date('2024-05-01T12:00:00.000Z'),
    updatedAtMs: createdAt.getTime(),
    originalCurrency: usd,
    sharedLedgerCurrency: usd,
    snapshots: [],
    matchingObligations: [{ from: 'sp-b', to: 'sp-a', amount: 500 }],
    oldSnapshot: null,
    oldProjectionValid: true,
    fingerprint: 'fp-1',
    ...overrides,
  }
}

const eurSnapshot: SharedExpenseFxSnapshot = {
  from: usd,
  to: eur,
  rate: 0.8,
  source: 'CUSTOM',
  lookupDate: '2024-05-01',
  asOfDate: '2024-05-01',
}

describe('friend ledger shared-expense swap projections', () => {
  it('loads active-pair projections in original currency matching only this pair', async () => {
    const thirdPartyRow = sharedRow({
      id: 'shared-third',
      participants: [
        {
          ledgerParticipantId: 'sp-a',
          accountId: 'acct-a',
          removedAt: null,
        },
        {
          ledgerParticipantId: 'sp-b',
          accountId: 'acct-b',
          removedAt: null,
        },
        {
          ledgerParticipantId: 'sp-c',
          accountId: 'acct-c',
          removedAt: null,
        },
      ],
      expense: expenseRow({
        paidBy: [{ ledgerParticipantId: 'sp-c', shares: 1000 }],
        paidFor: [
          { ledgerParticipantId: 'sp-a', shares: 1 },
          { ledgerParticipantId: 'sp-b', shares: 1 },
        ],
      }),
    })
    const { client } = fakeClient({
      group: activeGroup(),
      sharedExpenses: [thirdPartyRow, sharedRow()],
    })

    const state = await loadFriendLedgerSharedSwapState({
      client,
      groupId: 'grp-pair',
    })

    expect(state).not.toBeNull()
    expect(state!.oldLedger).toEqual(usd)
    expect(state!.projections).toHaveLength(1)
    expect(state!.projections[0]).toMatchObject({
      sharedExpenseId: 'shared-1',
      originalCurrency: usd,
      matchingObligations: [{ from: 'sp-b', to: 'sp-a', amount: 500 }],
      oldSnapshot: null,
      oldProjectionValid: true,
    })
    expect(state!.projections[0]!.fingerprint).toBeTruthy()
  })

  it('loads only inviter-to-pending legs on a pending pair and records the old snapshot', async () => {
    const participants = [
      {
        ledgerParticipantId: 'sp-inviter',
        accountId: 'acct-a',
        removedAt: null,
      },
      {
        ledgerParticipantId: 'sp-pending',
        accountId: null,
        removedAt: null,
        pendingFriendGroupId: 'grp-pending',
      },
      {
        ledgerParticipantId: 'sp-third',
        accountId: 'acct-c',
        removedAt: null,
      },
    ]
    const thirdPartyPays = sharedRow({
      id: 'shared-third-pending',
      ledger: { currency: '$', currencyCode: 'USD' },
      participants,
      expense: expenseRow({
        paidBy: [{ ledgerParticipantId: 'sp-third', shares: 1000 }],
        paidFor: [{ ledgerParticipantId: 'sp-pending', shares: 1 }],
      }),
    })
    const inviterPays = sharedRow({
      id: 'shared-inviter-pending',
      participants,
      ledger: { currency: '$', currencyCode: 'USD' },
      fxSnapshots: {
        version: 1,
        snapshots: [
          {
            from: usd,
            to: gbp,
            rate: 0.8,
            source: 'CUSTOM',
            lookupDate: '2024-05-01',
            asOfDate: '2024-05-01',
          },
        ],
      },
      expense: expenseRow({
        amount: 1000,
        paidBy: [{ ledgerParticipantId: 'sp-inviter', shares: 1000 }],
        paidFor: [{ ledgerParticipantId: 'sp-pending', shares: 1 }],
      }),
    })
    const { client } = fakeClient({
      group: pendingGroup(),
      sharedExpenses: [thirdPartyPays, inviterPays],
    })

    const state = await loadFriendLedgerSharedSwapState({
      client,
      groupId: 'grp-pending',
    })

    expect(state!.oldLedger).toEqual(gbp)
    expect(state!.projections).toHaveLength(1)
    expect(state!.projections[0]).toMatchObject({
      sharedExpenseId: 'shared-inviter-pending',
      originalCurrency: usd,
      oldSnapshot: expect.objectContaining({ to: gbp, rate: 0.8 }),
      oldProjectionValid: true,
      matchingObligations: [
        { from: 'sp-pending', to: 'sp-inviter', amount: 1000 },
      ],
    })
  })

  it('marks projections projectable only when the old snapshot resolves', async () => {
    const { client } = fakeClient({
      group: activeGroup({ ledger: eur }),
      sharedExpenses: [sharedRow()], // no USD->EUR snapshot stored
    })
    const state = await loadFriendLedgerSharedSwapState({
      client,
      groupId: 'grp-pair',
    })
    expect(state!.projections[0]).toMatchObject({
      oldSnapshot: null,
      oldProjectionValid: false,
    })
  })
})

describe('friend shared swap redenomination planning', () => {
  it('requests an O->N rate only when a new target snapshot is needed', () => {
    const fresh = planFriendSharedSwapRedenomination({
      projections: [projection()],
      targetLedger: eur,
    })
    expect(fresh.rateInputs).toEqual([
      {
        id: sharedSwapInputId('shared-1'),
        expenseDate: '2024-05-01',
        amount: 0,
      },
    ])
    expect(fresh.projections[0]).toMatchObject({
      targetIsOriginal: false,
      existingTargetSnapshot: null,
      needsTargetSnapshot: true,
    })

    const backToOriginal = planFriendSharedSwapRedenomination({
      projections: [projection()],
      targetLedger: usd,
    })
    expect(backToOriginal.rateInputs).toEqual([])
    expect(backToOriginal.projections[0]).toMatchObject({
      targetIsOriginal: true,
      existingTargetSnapshot: null,
      needsTargetSnapshot: false,
    })

    const existingRate = projection({ snapshots: [eurSnapshot] })
    const existing = planFriendSharedSwapRedenomination({
      projections: [existingRate],
      targetLedger: eur,
    })
    expect(existing.rateInputs).toEqual([])
    expect(existing.projections[0]).toMatchObject({
      targetIsOriginal: false,
      existingTargetSnapshot: eurSnapshot,
      needsTargetSnapshot: false,
    })
  })

  it('never silently revives an unprojectable old leg into a projectable target', () => {
    const broken = projection({ oldProjectionValid: false })
    const absentTarget = planFriendSharedSwapRedenomination({
      projections: [broken],
      targetLedger: eur,
    })
    expect(absentTarget.rateInputs).toEqual([])
    expect(absentTarget.projections[0]!.needsTargetSnapshot).toBe(false)

    expect(() =>
      planFriendSharedSwapRedenomination({
        projections: [broken],
        targetLedger: usd,
      }),
    ).toThrowError(/missing a frozen FX snapshot/i)
    expect(() =>
      planFriendSharedSwapRedenomination({
        projections: [
          projection({ oldProjectionValid: false, snapshots: [eurSnapshot] }),
        ],
        targetLedger: eur,
      }),
    ).toThrowError(/missing a frozen FX snapshot/i)
  })

  it('derives a new snapshot from the old rate and swap rate while retaining old history', () => {
    const oldSnapshot: SharedExpenseFxSnapshot = {
      from: eur,
      to: usd,
      rate: 1.1,
      source: 'CUSTOM',
      lookupDate: '2024-05-01',
      asOfDate: '2024-05-01',
    }
    const sourceProjection = projection({
      sharedExpenseId: 'shared-mixed',
      originalCurrency: eur,
      sharedLedgerCurrency: eur,
      oldSnapshot,
      snapshots: [oldSnapshot],
    })
    const plan = planFriendSharedSwapRedenomination({
      projections: [sourceProjection],
      targetLedger: gbp,
    })
    const pseudoId = sharedSwapInputId('shared-mixed')
    const [snapshotPlan] = buildFriendSharedSwapSnapshotPlans({
      ratePlan: plan,
      targetLedger: gbp,
      plannedRowsById: new Map([
        [pseudoId, { rateUsed: 0.5, rateDate: '2024-06-02' }],
      ]),
      rateSource: 'EXCHANGE',
    })

    expect(snapshotPlan).toMatchObject({
      sharedExpenseId: 'shared-mixed',
      fingerprint: sourceProjection.fingerprint,
      snapshot: {
        from: eur,
        to: gbp,
        rate: 0.55,
        source: 'CUSTOM',
        lookupDate: '2024-05-01',
        asOfDate: '2024-06-02',
      },
      storedSnapshots: {
        version: 1,
        snapshots: expect.arrayContaining([
          oldSnapshot,
          expect.objectContaining({ to: gbp, rate: 0.55 }),
        ]),
      },
    })
    expect(snapshotPlan!.storedSnapshots.snapshots).toHaveLength(2)
  })

  it('uses the explicit swap override as CUSTOM provenance for identity-original rows', () => {
    const plan = planFriendSharedSwapRedenomination({
      projections: [projection()],
      targetLedger: eur,
    })
    const [snapshotPlan] = buildFriendSharedSwapSnapshotPlans({
      ratePlan: plan,
      targetLedger: eur,
      plannedRowsById: new Map([
        [
          sharedSwapInputId('shared-1'),
          { rateUsed: 0.82, rateDate: '2024-06-02' },
        ],
      ]),
      rateSource: sharedSwapRateSourceForPair({
        modes: {
          'USD|EUR': { mode: 'fixed', date: '2024-06-02', override: 0.82 },
        },
        oldCode: 'USD',
        newCode: 'EUR',
      }),
    })
    expect(snapshotPlan!.snapshot).toMatchObject({
      from: usd,
      to: eur,
      rate: 0.82,
      source: 'CUSTOM',
    })
    expect(
      sharedSwapRateSourceForPair({
        modes: { 'USD|EUR': { mode: 'perDate' } },
        oldCode: 'USD',
        newCode: 'EUR',
      }),
    ).toBe('EXCHANGE')
    expect(
      sharedSwapRateSourceForPair({
        modes: {},
        oldCode: 'USD',
        newCode: 'EUR',
      }),
    ).toBe('EXCHANGE')
  })

  it('does not build plans without a resolved swap rate', () => {
    const plan = planFriendSharedSwapRedenomination({
      projections: [projection()],
      targetLedger: eur,
    })
    expect(() =>
      buildFriendSharedSwapSnapshotPlans({
        ratePlan: plan,
        targetLedger: eur,
        plannedRowsById: new Map(),
        rateSource: 'EXCHANGE',
      }),
    ).toThrowError(/missing a rate/i)
  })

  it('detects shared expense or ledger changes between planning and execution', async () => {
    const { client: beforeClient } = fakeClient({
      group: activeGroup(),
      sharedExpenses: [sharedRow()],
    })
    const before = await loadFriendLedgerSharedSwapState({
      client: beforeClient,
      groupId: 'grp-pair',
    })
    const { client: unchangedClient } = fakeClient({
      group: activeGroup(),
      sharedExpenses: [sharedRow()],
    })
    const unchanged = await loadFriendLedgerSharedSwapState({
      client: unchangedClient,
      groupId: 'grp-pair',
    })
    expect(() =>
      assertFriendSharedSwapStateUnchanged({
        expected: before!,
        actual: unchanged,
      }),
    ).not.toThrow()

    const { client: changedClient } = fakeClient({
      group: activeGroup(),
      sharedExpenses: [
        sharedRow({
          fxSnapshots: {
            version: 1,
            snapshots: [eurSnapshot],
          },
        }),
      ],
    })
    const changed = await loadFriendLedgerSharedSwapState({
      client: changedClient,
      groupId: 'grp-pair',
    })
    expect(() =>
      assertFriendSharedSwapStateUnchanged({
        expected: before!,
        actual: changed,
      }),
    ).toThrowError(/changed while the currency swap was running/i)
    expect(() =>
      assertFriendSharedSwapStateUnchanged({
        expected: before!,
        actual: null,
      }),
    ).toThrowError(/changed while the swap was running/i)
  })
})
