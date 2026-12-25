import { beforeEach, describe, expect, it, vi } from 'vitest'

import '../../../test/mocks'
import { prismaMock } from '../../../test/state'
import { clearCurrencyRateCache } from '../../currency-rates'
import { previewSharedExpenseFxForAccount } from './preview-fx'

const sharedExpenseId = 'shared-fx-preview'
const expenseDate = new Date('2026-01-15T12:00:00.000Z')

function accessRow(overrides: { ledgerId?: string } = {}) {
  return {
    id: sharedExpenseId,
    ledgerId: overrides.ledgerId ?? 'ledger-shared',
    expenseId: null,
    createdByAccountId: 'acct-a',
    ledger: { id: 'ledger-shared', currency: '$', currencyCode: 'USD' },
  }
}

function sharedExpenseDetails(
  overrides: {
    participants?: Array<{
      ledgerParticipantId: string
      accountId: string | null
      removedAt: Date | null
      pendingFriendGroupId?: string | null
    }>
    fxSnapshots?: unknown
    expense?: { expenseDate: Date } | null
  } = {},
) {
  return {
    id: sharedExpenseId,
    ledger: { currency: '$', currencyCode: 'USD' },
    fxSnapshots: overrides.fxSnapshots ?? null,
    expense: overrides.expense ?? null,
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
      {
        ledgerParticipantId: 'sp-c',
        accountId: 'acct-c',
        removedAt: null,
        pendingFriendGroupId: null,
      },
    ],
  }
}

function setupSharedExpense(details = sharedExpenseDetails()) {
  prismaMock.sharedExpense.findUnique.mockImplementation(((args: {
    select?: Record<string, unknown>
  }) => {
    if (args.select && 'fxSnapshots' in args.select) {
      return Promise.resolve(details)
    }
    return Promise.resolve(accessRow())
  }) as never)
}

function preview(
  overrides: Parameters<typeof previewSharedExpenseFxForAccount>[0],
) {
  return previewSharedExpenseFxForAccount({
    accountId: 'acct-a',
    expenseDate,
    originalCurrencyCode: 'USD',
    ...overrides,
  })
}

describe('previewSharedExpenseFxForAccount', () => {
  beforeEach(() => {
    clearCurrencyRateCache()
    setupSharedExpense()
    prismaMock.sharedExpenseParticipant.findFirst.mockResolvedValue({
      id: 'sep-a',
      ledgerParticipantId: 'sp-a',
    } as never)
  })

  it('requires active shared-expense access', async () => {
    prismaMock.sharedExpenseParticipant.findFirst.mockResolvedValue(null)
    await expect(
      preview({
        sharedExpenseId,
        obligations: [{ from: 'sp-b', to: 'sp-a', amount: 1000 }],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('rejects obligations that reference non-participants or removed participants', async () => {
    await expect(
      preview({
        sharedExpenseId,
        obligations: [{ from: 'sp-unknown', to: 'sp-a', amount: 1000 }],
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    setupSharedExpense(
      sharedExpenseDetails({
        participants: [
          {
            ledgerParticipantId: 'sp-a',
            accountId: 'acct-a',
            removedAt: null,
          },
          {
            ledgerParticipantId: 'sp-b',
            accountId: 'acct-b',
            removedAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        ],
      }),
    )
    await expect(
      preview({
        sharedExpenseId,
        obligations: [{ from: 'sp-b', to: 'sp-a', amount: 1000 }],
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('converts only referenced pair ledgers and returns only their snapshots', async () => {
    const storedSnapshot = (
      currency: string,
      currencyCode: string,
      rate: number,
    ) => ({
      from: { currency: '$', currencyCode: 'USD' },
      to: { currency, currencyCode },
      rate,
      source: 'CUSTOM' as const,
      lookupDate: '2026-01-15',
      asOfDate: '2026-01-15',
    })
    setupSharedExpense(
      sharedExpenseDetails({
        fxSnapshots: {
          version: 1,
          snapshots: [
            storedSnapshot('£', 'GBP', 0.8),
            // Not referenced as a destination by the resolved legs.
            storedSnapshot('€', 'EUR', 0.9),
          ],
        },
      }),
    )
    prismaMock.group.findMany.mockResolvedValue([
      {
        friendPairKey: 'acct-a:acct-b',
        ledger: { currency: '£', currencyCode: 'GBP' },
      },
      {
        friendPairKey: 'acct-b:acct-c',
        ledger: { currency: '¥', currencyCode: 'JPY' },
      },
    ] as never)

    const result = await preview({
      sharedExpenseId,
      obligations: [
        { from: 'sp-b', to: 'sp-a', amount: 1000 },
        // No friend ledger exists for A-C, so the missing ledger defaults to
        // the shared ledger currency (USD) with identity conversion.
        { from: 'sp-c', to: 'sp-a', amount: 300 },
      ],
    })

    expect(result.lookupDate).toBe('2026-01-15')
    expect(result.originalCurrency).toEqual({
      currency: '$',
      currencyCode: 'USD',
    })
    expect(result.legs).toEqual([
      {
        from: 'sp-b',
        to: 'sp-a',
        amount: 1000,
        convertedAmount: 800,
        destination: { currency: '£', currencyCode: 'GBP' },
        snapshot: expect.objectContaining({
          from: { currency: '$', currencyCode: 'USD' },
          to: { currency: '£', currencyCode: 'GBP' },
          rate: 0.8,
          source: 'CUSTOM',
          lookupDate: '2026-01-15',
        }),
      },
      {
        from: 'sp-c',
        to: 'sp-a',
        amount: 300,
        convertedAmount: 300,
        destination: { currency: '$', currencyCode: 'USD' },
        snapshot: null,
      },
    ])
    expect(result.snapshots).toEqual([
      expect.objectContaining({
        to: { currency: '£', currencyCode: 'GBP' },
        rate: 0.8,
      }),
    ])
    expect(JSON.stringify(result)).not.toContain('JPY')
    expect(JSON.stringify(result)).not.toContain('acct-b:acct-c')
  })

  it('applies manual rates from array destination entries', async () => {
    prismaMock.group.findMany.mockResolvedValue([
      {
        friendPairKey: 'acct-a:acct-b',
        ledger: { currency: '€', currencyCode: 'EUR' },
      },
    ] as never)

    const result = await preview({
      sharedExpenseId,
      obligations: [{ from: 'sp-b', to: 'sp-a', amount: 1000 }],
      manualRates: [
        { destination: { currency: '€', currencyCode: 'EUR' }, rate: 0.5 },
      ],
    })

    expect(result.legs).toEqual([
      {
        from: 'sp-b',
        to: 'sp-a',
        amount: 1000,
        convertedAmount: 500,
        destination: { currency: '€', currencyCode: 'EUR' },
        snapshot: expect.objectContaining({
          source: 'CUSTOM',
          rate: 0.5,
          lookupDate: '2026-01-15',
          asOfDate: '2026-01-15',
        }),
      },
    ])
    expect(result.snapshots).toHaveLength(1)
  })

  it('projects only inviter-pending legs and never reuses pending-ledger info for a third party', async () => {
    setupSharedExpense(
      sharedExpenseDetails({
        participants: [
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
        ],
      }),
    )
    prismaMock.group.findUnique.mockResolvedValue({
      id: 'grp-pending',
      groupType: 'FRIEND',
      friendPairKey: null,
      ledger: { currency: '£', currencyCode: 'GBP' },
      members: [
        {
          accountId: 'acct-a',
          ledgerParticipant: { id: 'pending-lp-inviter' },
        },
      ],
      invitations: [{ id: 'inv-1', ledgerParticipantId: 'pending-lp-pending' }],
    } as never)

    const result = await preview({
      sharedExpenseId,
      obligations: [
        { from: 'sp-pending', to: 'sp-inviter', amount: 1000 },
        { from: 'sp-third', to: 'sp-pending', amount: 600 },
      ],
      manualRates: { GBP: 0.8 },
    })

    expect(result.legs).toEqual([
      {
        from: 'sp-pending',
        to: 'sp-inviter',
        amount: 1000,
        convertedAmount: 800,
        destination: { currency: '£', currencyCode: 'GBP' },
        snapshot: expect.objectContaining({ rate: 0.8, source: 'CUSTOM' }),
      },
      {
        from: 'sp-third',
        to: 'sp-pending',
        amount: 600,
        convertedAmount: 600,
        destination: null,
        snapshot: null,
      },
    ])
    expect(result.snapshots).toHaveLength(1)
    expect(JSON.stringify(result)).not.toContain('grp-pending')
    expect(JSON.stringify(result)).not.toContain('pending-lp')
  })

  it('preserves a future-dated frozen snapshot across UTC days in preview and refreshes on date change', async () => {
    const futureExpenseDate = new Date('2027-02-10T12:00:00.000Z')
    const storedSnapshot = {
      from: { currency: '$', currencyCode: 'USD' },
      to: { currency: '€', currencyCode: 'EUR' },
      rate: 0.88,
      source: 'CUSTOM' as const,
      lookupDate: '2026-12-24',
      asOfDate: '2026-12-24',
      expenseDate: '2027-02-10',
    }
    setupSharedExpense(
      sharedExpenseDetails({
        expense: { expenseDate: futureExpenseDate },
        fxSnapshots: { version: 1, snapshots: [storedSnapshot] },
      }),
    )
    prismaMock.group.findMany.mockResolvedValue([
      {
        friendPairKey: 'acct-a:acct-b',
        ledger: { currency: '€', currencyCode: 'EUR' },
      },
    ] as never)
    const skippedFetch = vi.fn(async () => {
      throw new Error('provider should not be called')
    })
    const preserved = await preview({
      sharedExpenseId,
      expenseDate: futureExpenseDate,
      obligations: [{ from: 'sp-b', to: 'sp-a', amount: 1000 }],
      todayIso: '2026-12-25',
      fx: { fetchImpl: skippedFetch as never },
    })
    expect(skippedFetch).not.toHaveBeenCalled()
    expect(preserved.legs).toEqual([
      {
        from: 'sp-b',
        to: 'sp-a',
        amount: 1000,
        convertedAmount: 880,
        destination: { currency: '€', currencyCode: 'EUR' },
        snapshot: expect.objectContaining({
          rate: 0.88,
          source: 'CUSTOM',
          lookupDate: '2026-12-24',
        }),
      },
    ])
    expect(preserved.legs[0]?.snapshot).not.toHaveProperty('expenseDate')

    const changedFetch = vi.fn(
      async (date: string, base: string, quotes?: string[]) => ({
        base,
        date,
        rates: Object.fromEntries((quotes ?? []).map((quote) => [quote, 0.5])),
      }),
    )
    const refreshed = await preview({
      sharedExpenseId,
      expenseDate: new Date('2027-02-11T12:00:00.000Z'),
      obligations: [{ from: 'sp-b', to: 'sp-a', amount: 1000 }],
      todayIso: '2026-12-25',
      fx: { fetchImpl: changedFetch as never },
    })
    expect(changedFetch).toHaveBeenCalledWith('2026-12-25', 'USD', ['EUR'])
    expect(refreshed.legs[0]).toMatchObject({
      convertedAmount: 500,
      snapshot: expect.objectContaining({
        rate: 0.5,
        source: 'EXCHANGE',
        lookupDate: '2026-12-25',
      }),
    })
    expect(refreshed.legs[0]?.snapshot).not.toHaveProperty('expenseDate')
  })

  it('resolves exchange rates through the FX service and maps provider failures', async () => {
    const snapshotNoop = {
      from: { currency: '$', currencyCode: 'USD' },
      to: { currency: '€', currencyCode: 'EUR' },
      rate: 0.9,
      source: 'EXCHANGE' as const,
      lookupDate: '2026-01-15',
      asOfDate: '2026-01-15',
    }
    prismaMock.group.findMany.mockResolvedValue([
      {
        friendPairKey: 'acct-a:acct-b',
        ledger: { currency: '€', currencyCode: 'EUR' },
      },
    ] as never)

    const fetchImpl = vi.fn(
      async (date: string, base: string, quotes?: string[]) => ({
        base,
        date,
        rates: Object.fromEntries((quotes ?? []).map((quote) => [quote, 0.9])),
      }),
    )
    const result = await preview({
      sharedExpenseId,
      obligations: [{ from: 'sp-b', to: 'sp-a', amount: 1000 }],
      fx: { fetchImpl: fetchImpl as never },
    })
    expect(result.legs[0]).toMatchObject({
      convertedAmount: 900,
      snapshot: {
        ...snapshotNoop,
        providerSources: [
          { provider: 'frankfurter', base: 'USD', target: 'EUR' },
        ],
      },
    })

    const failing = vi.fn(async () => {
      throw new Error('network down')
    })
    clearCurrencyRateCache()
    await expect(
      preview({
        sharedExpenseId,
        obligations: [{ from: 'sp-b', to: 'sp-a', amount: 1000 }],
        fx: { fetchImpl: failing as never },
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
  })
})
