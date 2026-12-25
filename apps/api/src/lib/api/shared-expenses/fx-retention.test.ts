import { describe, expect, it } from 'vitest'

import {
  mergeSharedExpenseFxSnapshotsForPersistence,
  type SharedExpenseCurrency,
  type SharedExpenseFxSnapshot,
} from './fx'

const usd: SharedExpenseCurrency = { currency: '$', currencyCode: 'USD' }
const eur: SharedExpenseCurrency = { currency: '€', currencyCode: 'EUR' }
const gbp: SharedExpenseCurrency = { currency: '£', currencyCode: 'GBP' }
const custom: SharedExpenseCurrency = { currency: '₳', currencyCode: null }

describe('mergeSharedExpenseFxSnapshotsForPersistence', () => {
  it('keeps retired snapshots intact while live destinations stay authoritative', () => {
    const oldLiveEur: SharedExpenseFxSnapshot = {
      from: usd,
      to: eur,
      rate: 0.9,
      source: 'CUSTOM',
      lookupDate: '2026-01-15',
      asOfDate: '2026-01-15',
      expenseDate: '2026-01-15',
    }
    const retiredGbp: SharedExpenseFxSnapshot = {
      from: usd,
      to: gbp,
      rate: 0.7,
      source: 'EXCHANGE',
      lookupDate: '2026-12-24',
      asOfDate: '2026-12-23',
      expenseDate: '2027-02-10',
      providerSources: [
        {
          provider: 'frankfurter',
          base: 'USD',
          target: 'GBP',
          inverted: true,
        },
      ],
      via: ['USD->EUR->GBP'],
    }
    const retiredCustom: SharedExpenseFxSnapshot = {
      from: usd,
      to: custom,
      rate: 2,
      source: 'CUSTOM',
      lookupDate: '2026-01-10',
      asOfDate: '2026-01-10',
    }
    const staleIdentityUsd: SharedExpenseFxSnapshot = {
      from: eur,
      to: usd,
      rate: 1.1,
      source: 'EXCHANGE',
      lookupDate: '2026-01-01',
      asOfDate: '2026-01-01',
    }
    const refreshedEur: SharedExpenseFxSnapshot = {
      from: usd,
      to: eur,
      rate: 1.2,
      source: 'EXCHANGE',
      lookupDate: '2026-01-15',
      asOfDate: '2026-01-14',
      expenseDate: '2026-01-15',
    }

    const stored = mergeSharedExpenseFxSnapshotsForPersistence({
      existingSnapshots: {
        version: 1,
        snapshots: [oldLiveEur, retiredGbp, retiredCustom, staleIdentityUsd],
      },
      liveDestinations: [usd, eur],
      resolvedSnapshots: [refreshedEur],
    })

    expect(stored).toEqual({
      version: 1,
      snapshots: [retiredCustom, refreshedEur, retiredGbp],
    })
  })

  it('preserves stored snapshots when every destination is identity or retired', () => {
    const retired: SharedExpenseFxSnapshot = {
      from: usd,
      to: gbp,
      rate: 0.7,
      source: 'CUSTOM',
      lookupDate: '2026-12-20',
      asOfDate: '2026-12-20',
    }

    expect(
      mergeSharedExpenseFxSnapshotsForPersistence({
        existingSnapshots: { version: 1, snapshots: [retired] },
        liveDestinations: [usd],
        resolvedSnapshots: [],
      }),
    ).toEqual({ version: 1, snapshots: [retired] })
  })
})
