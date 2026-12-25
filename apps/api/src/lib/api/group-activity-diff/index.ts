import type {
  GroupActivityChange,
  GroupChangedField,
} from '@spliit/domain/activities'

import { colorDiffer } from './color.differ'
import { compositeGroupDiffer } from './composite.differ'
import { currencyDiffer } from './currency.differ'
import { emojiDiffer } from './emoji.differ'
import { entryCurrencyDiffer } from './entry-currency.differ'
import { informationDiffer } from './information.differ'
import { nameDiffer } from './name.differ'
import { settlementViewDiffer } from './settlement-view.differ'
import type { DiffableGroup, GroupChangeContext } from './types'

export { compositeGroupDiffer } from './composite.differ'
export type { CompositeGroupDiffer } from './composite.differ'
export type {
  DiffableGroup,
  GroupChangeContext,
  GroupDiffEmission,
  GroupDiffer,
} from './types'

export { colorDiffer } from './color.differ'
export { currencyDiffer } from './currency.differ'
export { emojiDiffer } from './emoji.differ'
export { entryCurrencyDiffer } from './entry-currency.differ'
export { informationDiffer } from './information.differ'
export { nameDiffer } from './name.differ'
export { settlementViewDiffer } from './settlement-view.differ'

const defaultDiffer = compositeGroupDiffer([
  nameDiffer,
  informationDiffer,
  currencyDiffer,
  entryCurrencyDiffer,
  settlementViewDiffer,
  emojiDiffer,
  colorDiffer,
])

export function getGroupChangedFields(
  oldGroup: DiffableGroup,
  newGroup: DiffableGroup,
): GroupChangedField[] | null {
  return defaultDiffer.changedFields(oldGroup, newGroup)
}

export function getGroupChangeSummary(
  oldGroup: DiffableGroup,
  newGroup: DiffableGroup,
  ctx: GroupChangeContext,
): {
  changedFields: GroupChangedField[]
  changes: GroupActivityChange[]
} | null {
  const diffs = defaultDiffer.changeSummary(oldGroup, newGroup, ctx)
  if (!diffs) return null
  return {
    changedFields: diffs.map((d) => d.field),
    changes: diffs as GroupActivityChange[],
  }
}
