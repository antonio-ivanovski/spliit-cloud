import type { SharedExpenseDetails } from './shared-expense-group'
import {
  mapSharedParticipantIds,
  sharedParticipantAccountId,
  sharedParticipantPendingFriendGroupId,
  stableSharedParticipantIdentity,
} from './shared-participant-identity'

export type SharedExpensePayload = NonNullable<SharedExpenseDetails['expense']>
type SharedExpenseParticipant = SharedExpenseDetails['participants'][number]
type DraftParticipant = {
  id: string
  accountId: string | null
  name: string
  pending?: boolean
  pendingFriendGroupId?: string | null
  removed?: boolean
}
type StoredShareRow = { ledgerParticipantId: string; shares: number }

const DUPLICATE_DRAFT_STORAGE_PREFIX =
  'spliit:shared-expenses:duplicate-draft:v2:'
const memoryDuplicateDrafts = new Map<string, SharedExpensePayload>()

function newId() {
  try {
    return crypto.randomUUID()
  } catch {
    return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

function sessionStorageOrNull(): Storage | null {
  try {
    if (typeof window === 'undefined') return null
    return window.sessionStorage
  } catch {
    return null
  }
}

function duplicateDraftStorageKey(
  accountId: string | null | undefined,
  draftId: string | null | undefined,
): string | null {
  if (!accountId || !draftId) return null
  return `${DUPLICATE_DRAFT_STORAGE_PREFIX}${encodeURIComponent(accountId)}:${encodeURIComponent(draftId)}`
}

function accountStoragePrefix(accountId: string): string {
  return `${DUPLICATE_DRAFT_STORAGE_PREFIX}${encodeURIComponent(accountId)}:`
}

function reviveExpense(value: unknown): SharedExpensePayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const expense = value as SharedExpensePayload
  const expenseDate = new Date(expense.expenseDate)
  const createdAt = new Date(expense.createdAt)
  if (
    Number.isNaN(expenseDate.getTime()) ||
    Number.isNaN(createdAt.getTime())
  ) {
    return null
  }
  return { ...expense, expenseDate, createdAt }
}

/**
 * Persist a freshly cloned expense for a newly started shared draft. Storage is
 * scoped by account and draft id, so another signed-in account on the same
 * device can never read or clear it.
 */
export function writeSharedExpenseDuplicateDraft(
  accountId: string | null | undefined,
  draftId: string,
  expense: SharedExpensePayload,
): boolean {
  const key = duplicateDraftStorageKey(accountId, draftId)
  if (!key || !accountId) return false
  memoryDuplicateDrafts.set(key, expense)
  const storage = sessionStorageOrNull()
  if (!storage) return true
  try {
    storage.setItem(key, JSON.stringify({ accountId, draftId, expense }))
  } catch {
    // The in-memory fallback still supports the same-tab navigation.
  }
  return true
}

export function readSharedExpenseDuplicateDraft(
  accountId: string | null | undefined,
  draftId: string,
): SharedExpensePayload | null {
  const key = duplicateDraftStorageKey(accountId, draftId)
  if (!key || !accountId) return null
  const storage = sessionStorageOrNull()
  if (storage) {
    try {
      const raw = storage.getItem(key)
      if (raw) {
        const parsed: unknown = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const record = parsed as {
            accountId?: unknown
            draftId?: unknown
            expense?: unknown
          }
          if (record.accountId === accountId && record.draftId === draftId) {
            const revived = reviveExpense(record.expense)
            if (revived) return revived
          }
        }
      }
    } catch {
      // Fall through to the in-memory copy below.
    }
  }
  return memoryDuplicateDrafts.get(key) ?? null
}

/**
 * Clear one draft clone, all clones for an account, or every clone when no
 * account id is supplied. Passing another account id never clears this one.
 */
export function clearSharedExpenseDuplicateDraft(
  accountId?: string | null,
  draftId?: string,
): void {
  const storage = sessionStorageOrNull()
  if (accountId === undefined || accountId === null) {
    memoryDuplicateDrafts.clear()
    if (storage) {
      try {
        for (let index = storage.length - 1; index >= 0; index -= 1) {
          const key = storage.key(index)
          if (key?.startsWith(DUPLICATE_DRAFT_STORAGE_PREFIX)) {
            storage.removeItem(key)
          }
        }
      } catch {
        // Storage can be unavailable; memory was still cleared.
      }
    }
    return
  }
  const prefix = accountStoragePrefix(accountId)
  const key = draftId ? duplicateDraftStorageKey(accountId, draftId) : null
  if (key) {
    memoryDuplicateDrafts.delete(key)
  } else {
    for (const memoryKey of memoryDuplicateDrafts.keys()) {
      if (memoryKey.startsWith(prefix)) memoryDuplicateDrafts.delete(memoryKey)
    }
  }
  if (!storage) return
  try {
    if (key) {
      storage.removeItem(key)
      return
    }
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const storageKey = storage.key(index)
      if (storageKey?.startsWith(prefix)) {
        storage.removeItem(storageKey)
      }
    }
  } catch {
    // Nothing to clear when storage is unavailable or corrupt.
  }
}

/**
 * Resolve friend account/groups needed to start a duplicate draft using only
 * stable identities. Pending friends come from authorized
 * `pendingFriendGroupId` values; missing or duplicate identities fail closed.
 */
export function resolveDuplicateDraftFriends(args: {
  participants: SharedExpenseParticipant[]
  currentAccountId: string | null
}): { friendAccountIds: string[]; friendGroupIds: string[] } | null {
  if (!args.currentAccountId) return null
  const friendAccountIds: string[] = []
  const friendGroupIds: string[] = []
  const seenIdentities = new Set<string>()

  for (const participant of args.participants) {
    if (participant.removed) continue
    const identity = stableSharedParticipantIdentity(participant)
    if (!identity || seenIdentities.has(identity)) return null
    seenIdentities.add(identity)
    const accountId = sharedParticipantAccountId(participant)
    if (accountId) {
      if (accountId === args.currentAccountId) continue
      if (!friendAccountIds.includes(accountId)) {
        friendAccountIds.push(accountId)
      }
      continue
    }
    const pendingFriendGroupId =
      sharedParticipantPendingFriendGroupId(participant)
    if (!pendingFriendGroupId) return null
    if (!friendGroupIds.includes(pendingFriendGroupId)) {
      friendGroupIds.push(pendingFriendGroupId)
    }
  }

  if (friendAccountIds.length + friendGroupIds.length === 0) return null
  return { friendAccountIds, friendGroupIds }
}

/**
 * True when the start-draft response lacks a stable identity present on the
 * source expense (for example pendingFriendGroupId was omitted). The caller
 * should fetch the fresh draft details before attempting to map participants.
 */
export function draftNeedsFreshParticipants(args: {
  sourceParticipants: SharedExpenseParticipant[]
  draftParticipants: DraftParticipant[]
}): boolean {
  const activeSource = args.sourceParticipants.filter(
    (participant) => !participant.removed,
  )
  const sourceIdentities = activeSource.map((participant) =>
    stableSharedParticipantIdentity(participant),
  )
  if (sourceIdentities.length === 0) return false
  if (sourceIdentities.some((identity) => !identity)) return false
  const activeDraft = args.draftParticipants.filter(
    (participant) => participant.removed !== true,
  )
  const draftIdentities = activeDraft.map((participant) =>
    stableSharedParticipantIdentity(participant),
  )
  if (draftIdentities.some((identity) => !identity)) return true
  const sourceSet = new Set(sourceIdentities as string[])
  const draftSet = new Set(draftIdentities as string[])
  if (sourceSet.size !== draftSet.size) return true
  for (const identity of sourceSet) {
    if (!draftSet.has(identity)) return true
  }
  return false
}

function mapShareRows(args: {
  rows: StoredShareRow[]
  participantIdMap: Map<string, string>
}): StoredShareRow[] | null {
  const { rows, participantIdMap } = args
  const mapped: StoredShareRow[] = []
  for (const row of rows) {
    const mappedId = participantIdMap.get(row.ledgerParticipantId)
    if (!mappedId) return null
    mapped.push({ ledgerParticipantId: mappedId, shares: row.shares })
  }
  return mapped
}

/**
 * Clone a shared expense into a new draft's canonical expense payload.
 *
 * Every participant reference is remapped by stable identity onto the fresh
 * draft's ledger participant ids. Missing or ambiguous identities fail closed
 * instead of dropping/reallocating shares. Receipts/documents are intentionally
 * dropped and comments live on the shared expense, so neither is duplicated.
 */
export function cloneSharedExpenseForDraft(args: {
  expense: SharedExpensePayload
  participantIdMap: Map<string, string>
  draftId: string
}): SharedExpensePayload | null {
  const { expense, participantIdMap, draftId } = args
  if (!draftId || participantIdMap.size === 0) return null

  const paidByList = mapShareRows({
    rows: expense.paidByList,
    participantIdMap,
  })
  if (!paidByList) return null

  const paidFor = mapShareRows({
    rows: expense.paidFor,
    participantIdMap,
  })
  if (!paidFor) return null

  const clonedItems = []
  for (const item of expense.items ?? []) {
    const itemPaidFor = mapShareRows({
      rows: item.paidFor,
      participantIdMap,
    })
    if (!itemPaidFor) return null
    clonedItems.push({
      ...item,
      id: newId(),
      paidFor: itemPaidFor,
    })
  }

  const remainder = expense.itemizedRemainder
  let itemizedRemainder = null
  if (remainder) {
    if (remainder.allocationMode === 'PROPORTIONAL') {
      itemizedRemainder = { ...remainder, paidFor: [] }
    } else {
      const remainderPaidFor = mapShareRows({
        rows: remainder.paidFor,
        participantIdMap,
      })
      if (!remainderPaidFor) return null
      itemizedRemainder = { ...remainder, paidFor: remainderPaidFor }
    }
  }

  return {
    ...expense,
    id: draftId,
    version: 1,
    createdAt: new Date(),
    documents: [],
    paidByList,
    paidFor,
    items: clonedItems,
    itemizedRemainder,
    recurrence: null,
    recurrenceSequence: null,
    recurringSeriesId: null,
    recurringSeries: null,
    previousExpenseId: null,
    nextExpenseId: null,
    originType: null,
  }
}

export function buildDuplicatedSharedExpense(args: {
  sourceExpense: SharedExpensePayload
  sourceParticipants: SharedExpenseParticipant[]
  draftId: string
  draftParticipants: DraftParticipant[]
}): {
  expense: SharedExpensePayload
  participantIdMap: Map<string, string>
} | null {
  const participantIdMap = mapSharedParticipantIds(
    args.sourceParticipants,
    args.draftParticipants,
  )
  if (!participantIdMap) return null
  const expense = cloneSharedExpenseForDraft({
    expense: args.sourceExpense,
    participantIdMap,
    draftId: args.draftId,
  })
  if (!expense) return null
  return { expense, participantIdMap }
}
