import { describe, expect, it } from 'vitest'

import { settlementViewDiffer } from './settlement-view.differ'
import type { DiffableGroup } from './types'

function makeGroup(overrides: Partial<DiffableGroup> = {}): DiffableGroup {
  return {
    name: 'Test Group',
    information: null,
    currency: '$',
    currencyCode: 'USD',
    defaultEntryCurrencyCode: null,
    defaultSettlementView: 'SIMPLIFIED',
    emoji: null,
    color: null,
    ...overrides,
  }
}

describe('settlementViewDiffer', () => {
  it('check returns false when the views match', () => {
    expect(
      settlementViewDiffer.check(
        makeGroup({ defaultSettlementView: 'DIRECT' }),
        makeGroup({ defaultSettlementView: 'DIRECT' }),
      ),
    ).toBe(false)
  })

  it('check returns true when the view changes', () => {
    expect(
      settlementViewDiffer.check(
        makeGroup({ defaultSettlementView: 'SIMPLIFIED' }),
        makeGroup({ defaultSettlementView: 'DIRECT' }),
      ),
    ).toBe(true)
  })

  it('treats a missing legacy value as SIMPLIFIED', () => {
    const legacy = makeGroup()
    delete (legacy as Partial<DiffableGroup>).defaultSettlementView
    expect(
      settlementViewDiffer.check(
        legacy,
        makeGroup({ defaultSettlementView: 'SIMPLIFIED' }),
      ),
    ).toBe(false)
    expect(
      settlementViewDiffer.diff(
        legacy,
        makeGroup({ defaultSettlementView: 'DIRECT' }),
        {},
      ),
    ).toEqual({
      field: 'defaultSettlementView',
      before: 'Simplified',
      after: 'Direct',
    })
  })

  it('diff returns null when unchanged', () => {
    expect(settlementViewDiffer.diff(makeGroup(), makeGroup(), {})).toBeNull()
  })

  it('diff includes formatted before/after labels when changed', () => {
    expect(
      settlementViewDiffer.diff(
        makeGroup({ defaultSettlementView: 'SIMPLIFIED' }),
        makeGroup({ defaultSettlementView: 'DIRECT' }),
        {},
      ),
    ).toEqual({
      field: 'defaultSettlementView',
      before: 'Simplified',
      after: 'Direct',
    })
  })

  it('field is "defaultSettlementView"', () => {
    expect(settlementViewDiffer.field).toBe('defaultSettlementView')
  })
})
