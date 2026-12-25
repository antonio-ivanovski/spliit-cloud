import {
  computePaidForFromItems,
  distributeRemainder,
  MAX_STORED_SHARES,
  type ExactAmount,
  type SplitMode,
} from '@spliit/domain'

export type ParticipantTargetRef =
  | { kind: 'participant'; id: string }
  | { kind: 'friendGroup'; id: string }

export type ParticipantReallocationInstruction = {
  fromParticipantId: string
  to: ParticipantTargetRef[]
}

export type ParticipantReallocation = {
  paidBy: ParticipantReallocationInstruction[]
  paidFor: ParticipantReallocationInstruction[]
  includeAddedInPaidFor: boolean
}

export type ParticipantAllocationParticipant = {
  ledgerParticipantId: string
  sharedExpenseParticipantId: string
  accountId: string | null
  pendingFriendGroupId: string | null
  removedAt: Date | null
  name: string
  image: string | null
}

export type PlannedAddedParticipant = {
  friendGroupId: string
  ledgerParticipantId: string
  sharedExpenseParticipantId: string
  accountId: string | null
  pendingFriendGroupId: string | null
  name: string
  image: string | null
  pending: boolean
  revive: boolean
}

export type ParticipantAllocationExpense = {
  id: string
  amount: number
  originalAmount: number | null
  splitMode: SplitMode
  paidBySplitMode: SplitMode
  paidByList: Array<{ ledgerParticipantId: string; shares: number }>
  paidFor: Array<{ ledgerParticipantId: string; shares: number }>
  items: Array<{
    id: string
    title: string
    unitPrice: number
    quantity: number
    amount: number
    splitMode: SplitMode
    paidFor: Array<{ ledgerParticipantId: string; shares: number }>
  }>
  itemizedRemainder: {
    splitMode: SplitMode
    allocationMode: 'CUSTOM' | 'PROPORTIONAL'
    paidFor: Array<{ ledgerParticipantId: string; shares: number }>
  } | null
}

export type ParticipantChangeBlockerCode =
  | 'cannotRemoveCreator'
  | 'cannotRemoveLastParticipant'
  | 'duplicateReallocationInstruction'
  | 'duplicateReallocationTarget'
  | 'emptyReallocationTargets'
  | 'invalidReallocationTarget'
  | 'invalidShares'
  | 'paidByReallocationRequired'
  | 'paidForReallocationRequired'
  | 'unknownReallocationParticipant'
  | 'unknownRemovedParticipant'

export type ParticipantChangeBlocker = {
  code: ParticipantChangeBlockerCode
  message: string
  participantId: string | null
  side: 'participants' | 'paidBy' | 'paidFor' | null
}

export type PlannedFinalParticipant = {
  ledgerParticipantId: string
  sharedExpenseParticipantId: string
  accountId: string | null
  pendingFriendGroupId: string | null
  name: string
  image: string | null
  pending: boolean
  added: boolean
  revive: boolean
}

export type ParticipantAllocationPlan = {
  paidByList: Array<{ ledgerParticipantId: string; shares: number }>
  paidForList: Array<{ ledgerParticipantId: string; shares: number }>
  items: Array<{
    id: string
    title: string
    unitPrice: number
    quantity: number
    amount: number
    splitMode: SplitMode
    paidFor: Array<{ ledgerParticipantId: string; shares: number }>
  }>
  itemizedRemainder: {
    splitMode: SplitMode
    allocationMode: 'CUSTOM' | 'PROPORTIONAL'
    paidFor: Array<{ ledgerParticipantId: string; shares: number }>
  } | null
}

export type PlanParticipantChangeInput = {
  expense: ParticipantAllocationExpense | null
  participants: ParticipantAllocationParticipant[]
  removeParticipantIds: string[]
  added: PlannedAddedParticipant[]
  reallocation: ParticipantReallocation
  creatorParticipantId: string
}

export type PlanParticipantChangeResult = {
  blockers: ParticipantChangeBlocker[]
  finalParticipants: PlannedFinalParticipant[]
  removedParticipantIds: string[]
  addedParticipants: PlannedAddedParticipant[]
  allocation: ParticipantAllocationPlan | null
}

type ShareRow = { ledgerParticipantId: string; shares: number }

function blocker(
  code: ParticipantChangeBlockerCode,
  message: string,
  args: {
    participantId?: string | null
    side?: ParticipantChangeBlocker['side']
  } = {},
): ParticipantChangeBlocker {
  return {
    code,
    message,
    participantId: args.participantId ?? null,
    side: args.side ?? null,
  }
}

type ItemSplitMode = Exclude<SplitMode, 'ITEMIZED'>

function normalizeItemMode(mode: SplitMode): ItemSplitMode {
  return mode === 'ITEMIZED' ? 'BY_AMOUNT' : mode
}

function normalizeMode(mode: SplitMode): SplitMode {
  // paidBy ITEMIZED is a dead path; treat it as BY_AMOUNT like balances do.
  return normalizeItemMode(mode)
}

function distributeEvenly(
  ids: string[],
  total: number,
): Record<string, number> {
  if (ids.length === 0) return {}
  const exact: Record<string, ExactAmount> = {}
  for (const id of ids) {
    exact[id] = { numerator: 1n, denominator: BigInt(ids.length) }
  }
  return distributeRemainder(exact, total, {
    strategy: 'PARTICIPANT_ID_DESC',
  })
}

function rowMap(rows: ShareRow[]): Map<string, number> {
  const map = new Map<string, number>()
  for (const row of rows) map.set(row.ledgerParticipantId, row.shares)
  return map
}

function pruneZeroRows(map: Map<string, number>): Map<string, number> {
  const next = new Map<string, number>()
  for (const [id, shares] of map) {
    if (shares !== 0) next.set(id, shares)
  }
  return next
}

function normalizeEvenlyRows(map: Map<string, number>): Map<string, number> {
  return new Map([...map.keys()].map((id) => [id, 1]))
}

function applyFlatRemoval(args: {
  rows: Map<string, number>
  removedIds: string[]
  targetsByRemovedId: Map<string, string[]>
  mode: SplitMode
}): Map<string, number> {
  const mode = normalizeMode(args.mode)
  const next = new Map(args.rows)
  for (const id of args.removedIds) {
    if (!next.has(id)) continue
    const weight = next.get(id)!
    const targetIds = args.targetsByRemovedId.get(id)
    next.delete(id)
    if (!targetIds || targetIds.length === 0) continue
    if (mode === 'EVENLY') {
      for (const target of targetIds) {
        if (!next.has(target)) next.set(target, 1)
      }
      continue
    }
    const distributed = distributeEvenly(targetIds, weight)
    for (const target of targetIds) {
      const add = distributed[target] ?? 0
      if (add === 0) continue
      next.set(target, (next.get(target) ?? 0) + add)
    }
  }
  return next
}

function applyIncludeAdded(args: {
  rows: Map<string, number>
  addedIds: string[]
  mode: SplitMode
  targetAmount?: number
}): { rows: Map<string, number>; blocker: ParticipantChangeBlocker | null } {
  const mode = normalizeMode(args.mode)
  const newIds = args.addedIds.filter((id) => !args.rows.has(id))
  if (newIds.length === 0) return { rows: args.rows, blocker: null }

  if (mode === 'EVENLY') {
    const next = new Map(args.rows)
    for (const id of newIds) next.set(id, 1)
    return { rows: next, blocker: null }
  }

  if (mode === 'BY_SHARES') {
    const next = new Map(args.rows)
    const existingWeights = [...next.values()].filter((value) => value > 0)
    const weightTotal = existingWeights.reduce((sum, value) => sum + value, 0)
    const existingCount = existingWeights.length
    if (existingCount === 0 || weightTotal <= 0) {
      for (const id of newIds) next.set(id, 100)
      return { rows: next, blocker: null }
    }
    const newTotal = Math.max(
      newIds.length,
      Math.round((weightTotal * newIds.length) / existingCount),
    )
    const exact: Record<string, ExactAmount> = {}
    for (const id of newIds) {
      exact[id] = {
        numerator: BigInt(weightTotal),
        denominator: BigInt(existingCount),
      }
    }
    const shares = distributeRemainder(exact, newTotal, {
      strategy: 'PARTICIPANT_ID_DESC',
    })
    for (const id of newIds) {
      const value = shares[id] ?? 0
      if (value <= 0) {
        return {
          rows: args.rows,
          blocker: blocker(
            'invalidShares',
            'The resulting share split is not valid.',
            { side: 'paidFor' },
          ),
        }
      }
      next.set(id, value)
    }
    return { rows: next, blocker: null }
  }

  // BY_PERCENTAGE / BY_AMOUNT: preserve existing ratios while carving out an
  // equal share for each newly included participant.
  const target = mode === 'BY_PERCENTAGE' ? 10_000 : (args.targetAmount ?? null)
  if (target == null || !Number.isInteger(target) || target === 0) {
    return {
      rows: args.rows,
      blocker: blocker(
        'invalidShares',
        'The resulting share split is not valid.',
        {
          side: 'paidFor',
        },
      ),
    }
  }
  const existingEntries = [...args.rows.entries()]
  if (existingEntries.length === 0) {
    const distributed = distributeEvenly(newIds, target)
    if (newIds.some((id) => (distributed[id] ?? 0) === 0)) {
      return {
        rows: args.rows,
        blocker: blocker(
          'invalidShares',
          'The amount is too small to split evenly across everyone.',
          { side: 'paidFor' },
        ),
      }
    }
    return {
      rows: new Map(newIds.map((id) => [id, distributed[id]!])),
      blocker: null,
    }
  }

  const existingTotal = existingEntries.reduce(
    (sum, [, value]) => sum + value,
    0,
  )
  if (existingTotal === 0) {
    return {
      rows: args.rows,
      blocker: blocker(
        'invalidShares',
        'The resulting share split is not valid.',
        {
          side: 'paidFor',
        },
      ),
    }
  }
  const existingCount = existingEntries.length
  const finalCount = existingCount + newIds.length
  const exact: Record<string, ExactAmount> = {}
  for (const [id, value] of existingEntries) {
    let numerator = BigInt(target) * BigInt(existingCount) * BigInt(value)
    let denominator = BigInt(finalCount) * BigInt(existingTotal)
    if (denominator < 0n) {
      numerator = -numerator
      denominator = -denominator
    }
    exact[id] = { numerator, denominator }
  }
  for (const id of newIds) {
    let numerator = BigInt(target)
    let denominator = BigInt(finalCount)
    if (denominator < 0n) {
      numerator = -numerator
      denominator = -denominator
    }
    exact[id] = { numerator, denominator }
  }
  const distributed = distributeRemainder(exact, target, {
    strategy: 'PARTICIPANT_ID_DESC',
  })
  const next = new Map<string, number>()
  for (const id of [...existingEntries.map(([id]) => id), ...newIds]) {
    const value = distributed[id] ?? 0
    if (value === 0) {
      return {
        rows: args.rows,
        blocker: blocker(
          'invalidShares',
          'The amount is too small to split evenly across everyone.',
          { side: 'paidFor' },
        ),
      }
    }
    next.set(id, value)
  }
  return { rows: next, blocker: null }
}

function validateShareRows(args: {
  rows: Map<string, number>
  mode: SplitMode
  side: 'paidBy' | 'paidFor'
  targetAmount?: number
  allowNegativeAmount?: boolean
  label?: string
}): ParticipantChangeBlocker | null {
  const mode = normalizeMode(args.mode)
  const label = args.label ?? (args.side === 'paidBy' ? 'paid-by' : 'split')
  if (args.rows.size === 0) {
    return blocker(
      'invalidShares',
      `The resulting ${label} allocation is empty.`,
      { side: args.side },
    )
  }
  for (const [id, shares] of args.rows) {
    if (!Number.isInteger(shares)) {
      return blocker(
        'invalidShares',
        `The resulting ${label} allocation is not valid.`,
        { side: args.side, participantId: id },
      )
    }
  }
  if (mode === 'EVENLY') return null
  if (mode === 'BY_SHARES') {
    for (const [id, shares] of args.rows) {
      if (shares < 1 || shares > MAX_STORED_SHARES) {
        return blocker(
          'invalidShares',
          `The resulting ${label} shares are outside the supported range.`,
          { side: args.side, participantId: id },
        )
      }
    }
    return null
  }
  if (mode === 'BY_PERCENTAGE') {
    let sum = 0
    for (const [id, shares] of args.rows) {
      if (shares <= 0) {
        return blocker(
          'invalidShares',
          `The resulting ${label} percentages are not valid.`,
          { side: args.side, participantId: id },
        )
      }
      sum += shares
    }
    if (sum !== 10_000) {
      return blocker(
        'invalidShares',
        `The resulting ${label} percentages must add up to 100%.`,
        { side: args.side },
      )
    }
    return null
  }
  // BY_AMOUNT
  const allowNegative = args.allowNegativeAmount === true
  let sum = 0
  for (const [id, shares] of args.rows) {
    if (shares === 0 || (!allowNegative && shares < 0)) {
      return blocker(
        'invalidShares',
        `The resulting ${label} amounts are not valid.`,
        { side: args.side, participantId: id },
      )
    }
    sum += shares
  }
  if (args.targetAmount != null && sum !== args.targetAmount) {
    return blocker(
      'invalidShares',
      `The resulting ${label} amounts do not add up to the expense total.`,
      { side: args.side },
    )
  }
  return null
}

function sortedRows(
  rows: Map<string, number>,
  rank: Map<string, number>,
  mode: SplitMode,
): ShareRow[] {
  const normalized =
    normalizeMode(mode) === 'EVENLY'
      ? normalizeEvenlyRows(rows)
      : pruneZeroRows(rows)
  return [...normalized.entries()]
    .sort(([left], [right]) => {
      const leftRank = rank.get(left) ?? Number.MAX_SAFE_INTEGER
      const rightRank = rank.get(right) ?? Number.MAX_SAFE_INTEGER
      if (leftRank !== rightRank) return leftRank - rightRank
      return left.localeCompare(right)
    })
    .map(([ledgerParticipantId, shares]) => ({ ledgerParticipantId, shares }))
}

function rowArrayForValidation(
  rows: Map<string, number>,
  mode: SplitMode,
): Map<string, number> {
  return normalizeMode(mode) === 'EVENLY'
    ? normalizeEvenlyRows(rows)
    : pruneZeroRows(rows)
}

function participantName(
  participants: Map<string, ParticipantAllocationParticipant>,
  id: string,
): string {
  return participants.get(id)?.name ?? 'This participant'
}

function resolveReallocationSide(args: {
  side: 'paidBy' | 'paidFor'
  instructions: ParticipantReallocationInstruction[]
  removedSet: Set<string>
  activeById: Map<string, ParticipantAllocationParticipant>
  finalActiveIds: Set<string>
  addedByFriendGroup: Map<string, PlannedAddedParticipant>
  blockers: ParticipantChangeBlocker[]
}): { targets: Map<string, string[]>; provided: Set<string> } {
  const { side, instructions, removedSet, activeById, finalActiveIds } = args
  const targets = new Map<string, string[]>()
  const provided = new Set<string>()
  for (const instruction of instructions) {
    const from = instruction.fromParticipantId
    if (provided.has(from)) {
      args.blockers.push(
        blocker(
          'duplicateReallocationInstruction',
          'Only one redistribution can be set per participant and side.',
          { side, participantId: from },
        ),
      )
      continue
    }
    provided.add(from)
    if (!removedSet.has(from) || !activeById.has(from)) {
      args.blockers.push(
        blocker(
          'unknownReallocationParticipant',
          'A redistribution refers to a participant who is not being removed.',
          { side, participantId: from },
        ),
      )
      continue
    }
    if (instruction.to.length === 0) {
      args.blockers.push(
        blocker(
          'emptyReallocationTargets',
          'Choose at least one person to receive the redistributed amount.',
          { side, participantId: from },
        ),
      )
      continue
    }
    const resolved: string[] = []
    const seen = new Set<string>()
    let invalid = false
    for (const ref of instruction.to) {
      let targetId: string | null = null
      if (ref.kind === 'participant') {
        if (finalActiveIds.has(ref.id)) targetId = ref.id
      } else {
        const added = args.addedByFriendGroup.get(ref.id)
        if (added) targetId = added.ledgerParticipantId
      }
      if (!targetId) {
        args.blockers.push(
          blocker(
            'invalidReallocationTarget',
            'Choose only remaining or newly added participants when redistributing shares.',
            { side, participantId: from },
          ),
        )
        invalid = true
        break
      }
      if (seen.has(targetId)) {
        args.blockers.push(
          blocker(
            'duplicateReallocationTarget',
            'A recipient can only appear once in a redistribution.',
            { side, participantId: from },
          ),
        )
        invalid = true
        break
      }
      seen.add(targetId)
      resolved.push(targetId)
    }
    if (!invalid) targets.set(from, resolved)
  }
  return { targets, provided }
}

export function planSharedExpenseParticipantChange(
  args: PlanParticipantChangeInput,
): PlanParticipantChangeResult {
  const blockers: ParticipantChangeBlocker[] = []
  const activeParticipants = args.participants.filter(
    (participant) => participant.removedAt == null,
  )
  const activeById = new Map(
    activeParticipants.map((participant) => [
      participant.ledgerParticipantId,
      participant,
    ]),
  )

  const knownRemovedIds: string[] = []
  const removedSet = new Set<string>()
  for (const id of args.removeParticipantIds) {
    if (removedSet.has(id)) continue
    removedSet.add(id)
    if (!activeById.has(id)) {
      blockers.push(
        blocker(
          'unknownRemovedParticipant',
          'A participant being removed is no longer active on this shared expense.',
          { side: 'participants', participantId: id },
        ),
      )
      continue
    }
    knownRemovedIds.push(id)
  }
  if (removedSet.has(args.creatorParticipantId)) {
    blockers.push(
      blocker(
        'cannotRemoveCreator',
        "You can't remove yourself from the shared expense.",
        { side: 'participants', participantId: args.creatorParticipantId },
      ),
    )
  }

  const finalExisting = activeParticipants.filter(
    (participant) => !removedSet.has(participant.ledgerParticipantId),
  )
  const finalParticipants: PlannedFinalParticipant[] = [
    ...finalExisting.map((participant) => ({
      ledgerParticipantId: participant.ledgerParticipantId,
      sharedExpenseParticipantId: participant.sharedExpenseParticipantId,
      accountId: participant.accountId,
      pendingFriendGroupId: participant.pendingFriendGroupId,
      name: participant.name,
      image: participant.image,
      pending:
        participant.accountId == null &&
        participant.pendingFriendGroupId != null,
      added: false,
      revive: false,
    })),
    ...args.added.map((participant) => ({
      ledgerParticipantId: participant.ledgerParticipantId,
      sharedExpenseParticipantId: participant.sharedExpenseParticipantId,
      accountId: participant.accountId,
      pendingFriendGroupId: participant.pendingFriendGroupId,
      name: participant.name,
      image: participant.image,
      pending: participant.pending,
      added: true,
      revive: participant.revive,
    })),
  ]
  if (finalParticipants.length < 2) {
    blockers.push(
      blocker(
        'cannotRemoveLastParticipant',
        'A shared expense needs at least two participants.',
        { side: 'participants' },
      ),
    )
  }

  const rank = new Map<string, number>()
  args.participants.forEach((participant, index) => {
    rank.set(participant.ledgerParticipantId, index)
  })
  let nextRank = args.participants.length
  for (const participant of args.added) {
    rank.set(participant.ledgerParticipantId, nextRank)
    nextRank += 1
  }

  const finalActiveIds = new Set(
    finalParticipants.map((participant) => participant.ledgerParticipantId),
  )
  const addedByFriendGroup = new Map(
    args.added.map((participant) => [participant.friendGroupId, participant]),
  )

  const paidByResolution = resolveReallocationSide({
    side: 'paidBy',
    instructions: args.reallocation.paidBy,
    removedSet,
    activeById,
    finalActiveIds,
    addedByFriendGroup,
    blockers,
  })
  const paidForResolution = resolveReallocationSide({
    side: 'paidFor',
    instructions: args.reallocation.paidFor,
    removedSet,
    activeById,
    finalActiveIds,
    addedByFriendGroup,
    blockers,
  })

  const expense = args.expense
  if (expense) {
    const hasPaidBy = (id: string) =>
      expense.paidByList.some(
        (row) => row.ledgerParticipantId === id && row.shares !== 0,
      )
    const hasAssigned = (id: string) =>
      expense.paidFor.some(
        (row) => row.ledgerParticipantId === id && row.shares !== 0,
      ) ||
      expense.items.some((item) =>
        item.paidFor.some(
          (row) => row.ledgerParticipantId === id && row.shares !== 0,
        ),
      ) ||
      (expense.itemizedRemainder?.paidFor.some(
        (row) => row.ledgerParticipantId === id && row.shares !== 0,
      ) ??
        false)

    for (const id of knownRemovedIds) {
      const name = participantName(activeById, id)
      if (hasPaidBy(id) && !paidByResolution.provided.has(id)) {
        blockers.push(
          blocker(
            'paidByReallocationRequired',
            `${name} paid toward this expense. Choose who should take over that paid amount.`,
            { side: 'paidBy', participantId: id },
          ),
        )
      }
      if (hasAssigned(id) && !paidForResolution.provided.has(id)) {
        blockers.push(
          blocker(
            'paidForReallocationRequired',
            `${name} has assigned shares. Choose who should receive them.`,
            { side: 'paidFor', participantId: id },
          ),
        )
      }
    }
  }

  if (blockers.length > 0) {
    return {
      blockers,
      finalParticipants,
      removedParticipantIds: knownRemovedIds,
      addedParticipants: args.added,
      allocation: null,
    }
  }

  if (!expense) {
    return {
      blockers: [],
      finalParticipants,
      removedParticipantIds: knownRemovedIds,
      addedParticipants: args.added,
      allocation: null,
    }
  }

  const weightTotal = expense.originalAmount ?? expense.amount
  const historicalParticipantIds = args.participants
    .filter(
      (participant) =>
        participant.removedAt != null &&
        !removedSet.has(participant.ledgerParticipantId),
    )
    .map((participant) => participant.ledgerParticipantId)

  // Paid-by side.
  const paidByMode = normalizeMode(expense.paidBySplitMode)
  let paidByMap = applyFlatRemoval({
    rows: rowMap(expense.paidByList),
    removedIds: knownRemovedIds,
    targetsByRemovedId: paidByResolution.targets,
    mode: paidByMode,
  })
  paidByMap = rowArrayForValidation(paidByMap, paidByMode)
  const paidByValidation = validateShareRows({
    rows: paidByMap,
    mode: paidByMode,
    side: 'paidBy',
    targetAmount: paidByMode === 'BY_AMOUNT' ? weightTotal : undefined,
    allowNegativeAmount: true,
    label: 'paid-by',
  })
  if (paidByValidation) blockers.push(paidByValidation)
  const paidByList = sortedRows(paidByMap, rank, paidByMode)

  let paidForList: ShareRow[] = []
  let nextItems: ParticipantAllocationPlan['items'] = expense.items.map(
    (item) => ({
      ...item,
      paidFor: sortedRows(rowMap(item.paidFor), rank, item.splitMode),
    }),
  )
  let nextRemainder: ParticipantAllocationPlan['itemizedRemainder'] =
    expense.itemizedRemainder
      ? {
          ...expense.itemizedRemainder,
          paidFor: sortedRows(
            rowMap(expense.itemizedRemainder.paidFor),
            rank,
            expense.itemizedRemainder.splitMode,
          ),
        }
      : null

  if (expense.splitMode === 'ITEMIZED') {
    const itemsSum = expense.items.reduce((sum, item) => sum + item.amount, 0)
    const remainderAmount = weightTotal - itemsSum
    const addedIds = args.added.map(
      (participant) => participant.ledgerParticipantId,
    )
    const nextItemsComputed: ParticipantAllocationPlan['items'] = []
    for (const item of expense.items) {
      const itemMode = normalizeMode(item.splitMode)
      let itemMap = rowMap(item.paidFor)
      if (knownRemovedIds.some((id) => itemMap.has(id))) {
        itemMap = applyFlatRemoval({
          rows: itemMap,
          removedIds: knownRemovedIds,
          targetsByRemovedId: paidForResolution.targets,
          mode: itemMode,
        })
      }
      if (args.reallocation.includeAddedInPaidFor) {
        const included = applyIncludeAdded({
          rows: itemMap,
          addedIds,
          mode: itemMode,
          targetAmount: itemMode === 'BY_AMOUNT' ? item.amount : undefined,
        })
        if (included.blocker) {
          blockers.push({
            ...included.blocker,
            message: `Item “${item.title}”: ${included.blocker.message}`,
          })
          itemMap = included.rows
        } else {
          itemMap = included.rows
        }
      }
      itemMap = rowArrayForValidation(itemMap, itemMode)
      const validation = validateShareRows({
        rows: itemMap,
        mode: itemMode,
        side: 'paidFor',
        targetAmount: itemMode === 'BY_AMOUNT' ? item.amount : undefined,
        allowNegativeAmount: itemMode === 'BY_AMOUNT',
        label: `item “${item.title}”`,
      })
      if (validation) blockers.push(validation)
      nextItemsComputed.push({
        ...item,
        paidFor: sortedRows(itemMap, rank, itemMode),
      })
    }
    nextItems = nextItemsComputed

    let remainderRows: ShareRow[] = []
    let nextRemainderPaidForMap: Map<string, number> | null = null
    if (expense.itemizedRemainder) {
      const remainderMode = normalizeMode(expense.itemizedRemainder.splitMode)
      if (expense.itemizedRemainder.allocationMode === 'CUSTOM') {
        let remainderMap = rowMap(expense.itemizedRemainder.paidFor)
        const hadRows = remainderMap.size > 0
        if (hadRows) {
          remainderMap = applyFlatRemoval({
            rows: remainderMap,
            removedIds: knownRemovedIds,
            targetsByRemovedId: paidForResolution.targets,
            mode: remainderMode,
          })
          if (args.reallocation.includeAddedInPaidFor) {
            const included = applyIncludeAdded({
              rows: remainderMap,
              addedIds,
              mode: remainderMode,
              targetAmount:
                remainderMode === 'BY_AMOUNT' ? remainderAmount : undefined,
            })
            if (included.blocker) blockers.push(included.blocker)
            remainderMap = included.rows
          }
          remainderMap = rowArrayForValidation(remainderMap, remainderMode)
          const validation = validateShareRows({
            rows: remainderMap,
            mode: remainderMode,
            side: 'paidFor',
            targetAmount:
              remainderMode === 'BY_AMOUNT' ? remainderAmount : undefined,
            allowNegativeAmount: remainderMode === 'BY_AMOUNT',
            label: 'remainder',
          })
          if (validation) blockers.push(validation)
        }
        nextRemainderPaidForMap = remainderMap
        remainderRows = sortedRows(remainderMap, rank, remainderMode)
      } else {
        nextRemainderPaidForMap = new Map()
      }
    }

    if (blockers.length > 0) {
      return {
        blockers,
        finalParticipants,
        removedParticipantIds: knownRemovedIds,
        addedParticipants: args.added,
        allocation: null,
      }
    }

    const targetedAddedIds = new Set<string>()
    const collectRowIds = (rows: Array<{ ledgerParticipantId: string }>) => {
      for (const row of rows) targetedAddedIds.add(row.ledgerParticipantId)
    }
    for (const item of nextItems) collectRowIds(item.paidFor)
    if (remainderRows.length > 0) collectRowIds(remainderRows)
    const addedComputeIds = args.reallocation.includeAddedInPaidFor
      ? addedIds
      : addedIds.filter((id) => targetedAddedIds.has(id))
    const computeIds = [
      ...new Set([
        ...finalExisting.map((p) => p.ledgerParticipantId),
        ...addedComputeIds,
        ...historicalParticipantIds,
      ]),
    ]
    const remainderForCompute = expense.itemizedRemainder
      ? {
          splitMode: normalizeItemMode(expense.itemizedRemainder.splitMode),
          allocationMode: expense.itemizedRemainder.allocationMode,
          paidFor:
            expense.itemizedRemainder.allocationMode === 'PROPORTIONAL'
              ? []
              : [...(nextRemainderPaidForMap ?? new Map()).entries()].map(
                  ([ledgerParticipantId, shares]) => ({
                    participant: ledgerParticipantId,
                    shares,
                  }),
                ),
        }
      : undefined
    try {
      const computed = computePaidForFromItems(
        nextItems.map((item) => ({
          id: item.id,
          title: item.title,
          unitPrice: item.unitPrice,
          quantity: item.quantity,
          amount: item.amount,
          splitMode: normalizeItemMode(item.splitMode),
          paidFor: item.paidFor.map((row) => ({
            participant: row.ledgerParticipantId,
            shares: row.shares,
          })),
        })),
        computeIds,
        weightTotal,
        remainderForCompute,
        expense.id,
      )
      paidForList = computed.paidFor
        .filter((row) => row.shares !== 0)
        .map((row) => ({
          ledgerParticipantId: row.participant,
          shares: row.shares,
        }))
        .sort((left, right) => {
          const leftRank =
            rank.get(left.ledgerParticipantId) ?? Number.MAX_SAFE_INTEGER
          const rightRank =
            rank.get(right.ledgerParticipantId) ?? Number.MAX_SAFE_INTEGER
          if (leftRank !== rightRank) return leftRank - rightRank
          return left.ledgerParticipantId.localeCompare(
            right.ledgerParticipantId,
          )
        })
      const computedValidation = validateShareRows({
        rows: rowMap(paidForList),
        mode: 'BY_AMOUNT',
        side: 'paidFor',
        targetAmount: weightTotal,
        allowNegativeAmount: false,
        label: 'split',
      })
      if (computedValidation) blockers.push(computedValidation)
    } catch {
      blockers.push(
        blocker('invalidShares', 'The resulting itemized split is not valid.', {
          side: 'paidFor',
        }),
      )
    }

    if (blockers.length > 0) {
      return {
        blockers,
        finalParticipants,
        removedParticipantIds: knownRemovedIds,
        addedParticipants: args.added,
        allocation: null,
      }
    }

    nextRemainder = expense.itemizedRemainder
      ? {
          splitMode: expense.itemizedRemainder.splitMode,
          allocationMode: expense.itemizedRemainder.allocationMode,
          paidFor: remainderRows,
        }
      : null
  } else {
    const paidForMode = normalizeMode(expense.splitMode)
    let paidForMap = applyFlatRemoval({
      rows: rowMap(expense.paidFor),
      removedIds: knownRemovedIds,
      targetsByRemovedId: paidForResolution.targets,
      mode: paidForMode,
    })
    if (args.reallocation.includeAddedInPaidFor) {
      const included = applyIncludeAdded({
        rows: paidForMap,
        addedIds: args.added.map(
          (participant) => participant.ledgerParticipantId,
        ),
        mode: paidForMode,
        targetAmount: paidForMode === 'BY_AMOUNT' ? weightTotal : undefined,
      })
      if (included.blocker) blockers.push(included.blocker)
      paidForMap = included.rows
    }
    paidForMap = rowArrayForValidation(paidForMap, paidForMode)
    const paidForValidation = validateShareRows({
      rows: paidForMap,
      mode: paidForMode,
      side: 'paidFor',
      targetAmount: paidForMode === 'BY_AMOUNT' ? weightTotal : undefined,
      allowNegativeAmount: false,
      label: 'split',
    })
    if (paidForValidation) blockers.push(paidForValidation)
    paidForList = sortedRows(paidForMap, rank, paidForMode)
  }

  if (blockers.length > 0) {
    return {
      blockers,
      finalParticipants,
      removedParticipantIds: knownRemovedIds,
      addedParticipants: args.added,
      allocation: null,
    }
  }

  return {
    blockers: [],
    finalParticipants,
    removedParticipantIds: knownRemovedIds,
    addedParticipants: args.added,
    allocation: {
      paidByList,
      paidForList,
      items: nextItems,
      itemizedRemainder: nextRemainder,
    },
  }
}
