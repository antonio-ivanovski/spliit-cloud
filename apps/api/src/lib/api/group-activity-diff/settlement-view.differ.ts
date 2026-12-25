import { createFormattedValueDiffer } from '../activity-diff/factories'
import type { GroupDiffer } from './types'

function formatSettlementView(
  view: 'SIMPLIFIED' | 'DIRECT' | null | undefined,
): string {
  return view === 'DIRECT' ? 'Direct' : 'Simplified'
}

export const settlementViewDiffer: GroupDiffer = createFormattedValueDiffer({
  field: 'defaultSettlementView',
  equals: (oldGroup, newGroup) =>
    (oldGroup.defaultSettlementView ?? 'SIMPLIFIED') ===
    (newGroup.defaultSettlementView ?? 'SIMPLIFIED'),
  format: (group) => formatSettlementView(group.defaultSettlementView),
})
