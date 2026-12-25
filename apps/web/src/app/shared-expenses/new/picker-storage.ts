const PICKER_SELECTION_SUFFIX = 'shared-expenses:picker-selection:v1'
const RECENT_COMBINATIONS_SUFFIX = 'shared-expenses:recent-combinations:v1'
const MAX_RECENT_COMBINATIONS = 3

export type StoredPickerSelection = {
  friendGroupIds: string[]
  currencyCode: string
}

const EMPTY_SELECTION: StoredPickerSelection = {
  friendGroupIds: [],
  currencyCode: '',
}

function accountStorageKey(
  accountId: string,
  suffix: typeof PICKER_SELECTION_SUFFIX | typeof RECENT_COMBINATIONS_SUFFIX,
) {
  return `spliit:account:${encodeURIComponent(accountId)}:${suffix}`
}

function parseFriendGroupIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const ids: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) return null
    if (!ids.includes(item)) ids.push(item)
  }
  return ids
}

export function readPickerSelection(
  accountId: string | null | undefined,
): StoredPickerSelection {
  if (!accountId) return { ...EMPTY_SELECTION }
  try {
    if (typeof window === 'undefined') return { ...EMPTY_SELECTION }
    const raw = window.sessionStorage.getItem(
      accountStorageKey(accountId, PICKER_SELECTION_SUFFIX),
    )
    if (!raw) return { ...EMPTY_SELECTION }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return { ...EMPTY_SELECTION }
    const record = parsed as {
      friendGroupIds?: unknown
      currencyCode?: unknown
    }
    return {
      friendGroupIds: parseFriendGroupIds(record.friendGroupIds) ?? [],
      currencyCode:
        typeof record.currencyCode === 'string' ? record.currencyCode : '',
    }
  } catch {
    return { ...EMPTY_SELECTION }
  }
}

export function writePickerSelection(
  accountId: string | null | undefined,
  selection: StoredPickerSelection,
) {
  if (!accountId) return
  try {
    if (typeof window === 'undefined') return
    window.sessionStorage.setItem(
      accountStorageKey(accountId, PICKER_SELECTION_SUFFIX),
      JSON.stringify(selection),
    )
  } catch {
    // Storage can be unavailable in privacy mode; selection still works in memory.
  }
}

function canonicalCombination(friendGroupIds: string[]) {
  return [...friendGroupIds].sort()
}

function sameCombination(a: string[], b: string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index])
}

function readCombinationsForAccount(accountId: string) {
  try {
    if (typeof window === 'undefined') return []
    const raw = window.localStorage.getItem(
      accountStorageKey(accountId, RECENT_COMBINATIONS_SUFFIX),
    )
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const combinations: string[][] = []
    for (const entry of parsed) {
      const ids = parseFriendGroupIds(entry)
      if (!ids || ids.length < 2) continue
      const canonical = canonicalCombination(ids)
      if (combinations.some((item) => sameCombination(item, canonical))) {
        continue
      }
      combinations.push(canonical)
      if (combinations.length === MAX_RECENT_COMBINATIONS) break
    }
    return combinations
  } catch {
    return []
  }
}

export function readRecentCombinations(
  accountId: string | null | undefined,
): string[][] {
  if (!accountId) return []
  return readCombinationsForAccount(accountId)
}

export function rememberRecentCombination(
  accountId: string | null | undefined,
  friendGroupIds: string[],
): string[][] {
  const canonical = canonicalCombination([...new Set(friendGroupIds)])
  if (canonical.length < 2) return readRecentCombinations(accountId)
  const existing = readRecentCombinations(accountId)
  const next = [
    canonical,
    ...existing.filter((item) => !sameCombination(item, canonical)),
  ].slice(0, MAX_RECENT_COMBINATIONS)
  if (accountId) {
    try {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(
          accountStorageKey(accountId, RECENT_COMBINATIONS_SUFFIX),
          JSON.stringify(next),
        )
      }
    } catch {
      // Storage can be unavailable in privacy mode; recent combinations still
      // remain available for this mounted picker.
    }
  }
  return next
}
