import {
  getCurrency,
  isSettlementCategory,
  type SplitMode,
} from '@spliit/domain'
import {
  resolveCurrencyCode,
  supportedCurrencyCodes,
} from '@spliit/domain/currency'
import {
  detectProvidersFromText,
  runParseSpliitJson,
  runParseWithRegistry,
  sha256Hex,
  type NormalizedSource,
  type ProviderId,
} from '@spliit/domain/import'

export type SharedExpenseImportFriend = {
  friendGroupId: string
  accountId: string | null
  name: string
  image: string | null
  currency: string
  currencyCode: string | null
  pending: boolean
}

export type SharedExpenseImportShareMode = Exclude<SplitMode, 'ITEMIZED'>

export type SharedExpenseImportMappingChoice =
  | { mode: 'SELF' }
  | { mode: 'FRIEND'; friendGroupId: string }

export type SharedExpenseImportMappingChoices = Record<
  string,
  SharedExpenseImportMappingChoice | null | undefined
>

export type SharedExpenseImportParticipantMapping =
  | {
      sourceParticipantId: string
      sourceName: string
      mode: 'SELF'
    }
  | {
      sourceParticipantId: string
      sourceName: string
      mode: 'FRIEND'
      friendGroupId: string
    }

export type SharedExpenseImportRowPayload = {
  rowId: string
  rowNumber: number
  source: {
    baseFingerprint: string
    originFingerprint: string
  }
  title: string
  expenseDate: string
  expenseTimeZone: string
  amount: number
  currency: string
  category: string
  notes: string | null
  splitMode: SharedExpenseImportShareMode
  paidBySplitMode: SharedExpenseImportShareMode
  paidBy: Array<{ sourceParticipantId: string; shares: number }>
  paidFor: Array<{ sourceParticipantId: string; shares: number }>
  approvedDuplicateKeys?: string[]
}

export type SharedExpenseImportDuplicateMatch = {
  key: string
  kind: 'EXACT_IMPORT' | 'EXISTING_SHARED_EXPENSE' | 'CURRENT_FILE'
  expenseId: string | null
  sourceRowId: string | null
  title: string | null
  expenseDate: string | null
  amount: number | null
  currency: string | null
}

export type SharedExpenseImportDuplicateResult = {
  rowId: string
  rowNumber: number
  matches: SharedExpenseImportDuplicateMatch[]
}

export type SharedExpenseImportPreviewResult = {
  rows: SharedExpenseImportDuplicateResult[]
}

export type SharedExpenseImportResultExpense = {
  rowId: string
  rowNumber: number
  sharedExpenseId: string
  expenseId: string
  ledgerId: string
  currency: string
  currencyCode: string | null
  friendGroupIds: string[]
}

export type SharedExpenseImportResult = {
  importedCount: number
  expenses: SharedExpenseImportResultExpense[]
}

export type ParsedSharedExpenseImport =
  | {
      ok: true
      provider: ProviderId
      sources: NormalizedSource[]
      isJson?: boolean
    }
  | { ok: false; error: string }

function normalizedName(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase()
}

/** Parse a CSV/JSON export through the domain provider parsers. */
export function parseSharedExpenseImportText(
  text: string,
): ParsedSharedExpenseImport {
  const trimmed = text.trim()
  if (!trimmed) return { ok: false, error: 'The file is empty.' }

  if (trimmed.startsWith('{')) {
    try {
      const body: unknown = JSON.parse(trimmed)
      const result = runParseSpliitJson(body)
      if (!result.ok) return { ok: false, error: result.error }
      return {
        ok: true,
        provider: 'spliit',
        sources: [result.source],
        isJson: true,
      }
    } catch {
      return { ok: false, error: 'This file is not valid JSON.' }
    }
  }

  const detected = detectProvidersFromText(text)
  if (detected.length === 0) {
    return {
      ok: false,
      error:
        'No supported CSV export was detected. Use a Spliit, Splitwise, Cospend, Tricount, or Settle Up export.',
    }
  }
  const provider = detected[0]!
  const result = runParseWithRegistry(provider, text)
  if (!result.ok) return { ok: false, error: result.error }
  const sources = 'sources' in result ? result.sources : [result.source]
  if (sources.length === 0) {
    return {
      ok: false,
      error: 'The file did not contain any groups to import.',
    }
  }
  return { ok: true, provider, sources }
}

function canonicalShareKey(rows: Array<{ sourceId: string; shares: number }>) {
  return rows
    .map((row) => `${row.sourceId}:${row.shares}`)
    .sort((left, right) => left.localeCompare(right))
    .join(',')
}

/**
 * Convert a parsed source's expenses into server-request rows with stable
 * fingerprints.
 */
export async function buildSharedExpenseImportRows(
  source: NormalizedSource,
): Promise<SharedExpenseImportRowPayload[]> {
  const rows: SharedExpenseImportRowPayload[] = []
  const occurrences = new Map<string, number>()
  for (const [index, expense] of source.expenses.entries()) {
    const currency = (
      expense.amountCurrency ||
      source.currencyCode ||
      source.currency ||
      ''
    ).trim()
    const baseMaterial = JSON.stringify({
      provider: source.provider,
      sourceGroupId: source.sourceGroupId,
      title: expense.title,
      expenseDate: expense.expenseDate.slice(0, 10),
      category: expense.category,
      amount: expense.amount,
      currency,
      notes: expense.notes ?? null,
      splitMode: expense.splitMode,
      paidBy: canonicalShareKey(expense.paidBy),
      paidFor: canonicalShareKey(expense.paidFor),
    })
    const baseFingerprint = await sha256Hex(
      ['shared-expense-import-row', 'v1', baseMaterial].join('|'),
    )
    const occurrence = (occurrences.get(baseFingerprint) ?? 0) + 1
    occurrences.set(baseFingerprint, occurrence)
    const originFingerprint = await sha256Hex(
      `${baseFingerprint}|occurrence:${occurrence}`,
    )
    const rowNumber = index + 1
    rows.push({
      rowId: `${rowNumber}-${originFingerprint.slice(0, 12)}`,
      rowNumber,
      source: { baseFingerprint, originFingerprint },
      title: expense.title,
      expenseDate: expense.expenseDate.slice(0, 10),
      expenseTimeZone: 'UTC',
      amount: expense.amount,
      currency,
      category: expense.category,
      notes: expense.notes ?? null,
      splitMode: expense.splitMode,
      paidBySplitMode: 'BY_AMOUNT',
      paidBy: expense.paidBy.map((row) => ({
        sourceParticipantId: row.sourceId,
        shares: row.shares,
      })),
      paidFor: expense.paidFor.map((row) => ({
        sourceParticipantId: row.sourceId,
        shares: row.shares,
      })),
    })
  }
  return rows
}

const MIN_IMPORT_AMOUNT = -2_147_483_648
const MAX_IMPORT_AMOUNT = 2_147_483_647

export function defaultSelectedSharedExpenseImportRowIds(
  rows: SharedExpenseImportRowPayload[],
): Set<string> {
  return new Set(
    rows
      .filter(
        (row) =>
          row.amount !== 0 &&
          !isSettlementCategory(row.category) &&
          row.currency.trim().length > 0,
      )
      .map((row) => row.rowId),
  )
}

/** Suggest exact case-insensitive name mappings to you or a friend ledger. */
export function suggestSharedExpenseImportMappings(args: {
  participants: NormalizedSource['participants']
  friends: SharedExpenseImportFriend[]
  currentAccountName?: string | null
}): Record<string, SharedExpenseImportMappingChoice> {
  const suggestions: Record<string, SharedExpenseImportMappingChoice> = {}
  const accountName = args.currentAccountName
    ? normalizedName(args.currentAccountName)
    : null
  const friendsByName = new Map<string, SharedExpenseImportFriend[]>()
  for (const friend of args.friends) {
    const key = normalizedName(friend.name)
    const list = friendsByName.get(key) ?? []
    list.push(friend)
    friendsByName.set(key, list)
  }
  const usedFriendGroups = new Set<string>()
  let selfUsed = false
  for (const participant of args.participants) {
    const name = normalizedName(participant.sourceName)
    if (name && accountName && name === accountName && !selfUsed) {
      suggestions[participant.sourceId] = { mode: 'SELF' }
      selfUsed = true
      continue
    }
    const matches = (friendsByName.get(name) ?? []).filter(
      (friend) => !usedFriendGroups.has(friend.friendGroupId),
    )
    if (matches.length === 1) {
      const friend = matches[0]!
      suggestions[participant.sourceId] = {
        mode: 'FRIEND',
        friendGroupId: friend.friendGroupId,
      }
      usedFriendGroups.add(friend.friendGroupId)
    }
  }
  return suggestions
}

export function requiredSourceParticipantIds(
  rows: SharedExpenseImportRowPayload[],
  selectedRowIds: Set<string>,
): Set<string> {
  const ids = new Set<string>()
  for (const row of rows) {
    if (!selectedRowIds.has(row.rowId)) continue
    for (const share of [...row.paidBy, ...row.paidFor]) {
      ids.add(share.sourceParticipantId)
    }
  }
  return ids
}

export function missingMappedSourceParticipantIds(args: {
  rows: SharedExpenseImportRowPayload[]
  selectedRowIds: Set<string>
  mappings: SharedExpenseImportMappingChoices
}): string[] {
  const missing: string[] = []
  for (const id of requiredSourceParticipantIds(
    args.rows,
    args.selectedRowIds,
  )) {
    if (!args.mappings[id]) missing.push(id)
  }
  return missing
}

export const UNMAPPED_PARTICIPANT_VALUE = 'UNMAPPED'

export function mappingValueForChoice(
  choice: SharedExpenseImportMappingChoice | null | undefined,
): string {
  if (!choice) return UNMAPPED_PARTICIPANT_VALUE
  return choice.mode === 'SELF' ? 'SELF' : `FRIEND:${choice.friendGroupId}`
}

export function mappingChoiceForValue(
  value: string | null | undefined,
): SharedExpenseImportMappingChoice | null {
  if (!value || value === UNMAPPED_PARTICIPANT_VALUE) return null
  if (value === 'SELF') return { mode: 'SELF' }
  if (value.startsWith('FRIEND:')) {
    const friendGroupId = value.slice('FRIEND:'.length)
    return friendGroupId ? { mode: 'FRIEND', friendGroupId } : null
  }
  return null
}

export function toParticipantMappingPayload(args: {
  participants: NormalizedSource['participants']
  mappings: SharedExpenseImportMappingChoices
  requiredIds?: Set<string>
}): SharedExpenseImportParticipantMapping[] {
  const mappings: SharedExpenseImportParticipantMapping[] = []
  for (const participant of args.participants) {
    if (args.requiredIds && !args.requiredIds.has(participant.sourceId)) {
      continue
    }
    const choice = args.mappings[participant.sourceId]
    if (!choice) continue
    if (choice.mode === 'SELF') {
      mappings.push({
        sourceParticipantId: participant.sourceId,
        sourceName: participant.sourceName,
        mode: 'SELF',
      })
    } else {
      mappings.push({
        sourceParticipantId: participant.sourceId,
        sourceName: participant.sourceName,
        mode: 'FRIEND',
        friendGroupId: choice.friendGroupId,
      })
    }
  }
  return mappings
}

export function selectedRowsPayload(args: {
  rows: SharedExpenseImportRowPayload[]
  selectedRowIds: Set<string>
  approvedDuplicateKeysByRowId: Map<string, string[]>
}): SharedExpenseImportRowPayload[] {
  return args.rows
    .filter((row) => args.selectedRowIds.has(row.rowId))
    .map((row) => {
      const approved = args.approvedDuplicateKeysByRowId.get(row.rowId) ?? []
      return approved.length > 0
        ? { ...row, approvedDuplicateKeys: approved }
        : row
    })
}

function currencyMatchesFriend(
  rawCurrency: string,
  friend: Pick<SharedExpenseImportFriend, 'currency' | 'currencyCode'>,
): boolean {
  const token = rawCurrency.trim()
  if (!token) return false
  const upper = token.toUpperCase()
  if (friend.currencyCode && upper === friend.currencyCode.toUpperCase()) {
    return true
  }
  if (friend.currencyCode) {
    const symbol = getCurrency(friend.currencyCode)?.symbol
    if (symbol && token === symbol) return true
  }
  return token === friend.currency || upper === friend.currency.toUpperCase()
}

function isSupportedCurrencyCode(code: string | null | undefined): boolean {
  const normalized = code?.trim().toUpperCase()
  return Boolean(
    normalized &&
    (supportedCurrencyCodes as readonly string[]).includes(normalized),
  )
}

function sameCurrencyIdentity(
  left: { currency: string; currencyCode: string | null },
  right: { currency: string; currencyCode: string | null },
): boolean {
  const leftCode = left.currencyCode?.trim()
  const rightCode = right.currencyCode?.trim()
  if (leftCode || rightCode) {
    return Boolean(
      leftCode &&
      rightCode &&
      leftCode.toUpperCase() === rightCode.toUpperCase(),
    )
  }
  return left.currency === right.currency
}

function isValidImportAmount(amount: number): boolean {
  return (
    Number.isInteger(amount) &&
    amount !== 0 &&
    amount >= MIN_IMPORT_AMOUNT &&
    amount <= MAX_IMPORT_AMOUNT
  )
}

export type SharedExpenseImportRowIssueCode =
  | 'missingTitle'
  | 'invalidAmount'
  | 'invalidDate'
  | 'settlementCategory'
  | 'missingCurrency'
  | 'unmappedParticipant'
  | 'noFriend'
  | 'currencyMismatch'
  | 'invalidShares'

export type SharedExpenseImportRowIssue = {
  code: SharedExpenseImportRowIssueCode
  params?: Record<string, string | number>
}

function isValidImportDate(value: string): boolean {
  const trimmed = value.trim()
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
  if (dateOnly) {
    const date = new Date(
      Date.UTC(
        Number(dateOnly[1]),
        Number(dateOnly[2]) - 1,
        Number(dateOnly[3]),
        12,
      ),
    )
    return (
      date.getUTCFullYear() === Number(dateOnly[1]) &&
      date.getUTCMonth() === Number(dateOnly[2]) - 1 &&
      date.getUTCDate() === Number(dateOnly[3])
    )
  }
  return !Number.isNaN(new Date(trimmed).getTime())
}

function validateLocalShares(args: {
  rows: Array<{ sourceParticipantId: string; shares: number }>
  mode: SharedExpenseImportShareMode
  amount: number
  paidBy: boolean
}): boolean {
  const { rows, mode, amount, paidBy } = args
  if (rows.length === 0) return false
  let sum = 0
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row.sourceParticipantId || seen.has(row.sourceParticipantId)) {
      return false
    }
    seen.add(row.sourceParticipantId)
    if (!Number.isInteger(row.shares)) return false
    if (mode === 'BY_SHARES') {
      if (row.shares < 1 || row.shares > 100_000_000) return false
    } else if (paidBy && mode === 'BY_AMOUNT') {
      if (row.shares === 0) return false
    } else if (row.shares <= 0) {
      return false
    }
    sum += row.shares
  }
  if (mode === 'BY_AMOUNT') return sum === amount
  if (mode === 'BY_PERCENTAGE') return sum === 10_000
  return true
}

/** Fast client-side preview validation; the API re-validates authoritatively. */
export function getSharedExpenseImportRowIssues(args: {
  row: SharedExpenseImportRowPayload
  mappings: SharedExpenseImportMappingChoices
  friends: SharedExpenseImportFriend[]
}): SharedExpenseImportRowIssue[] {
  const { row, mappings, friends } = args
  const issues: SharedExpenseImportRowIssue[] = []
  const friendsById = new Map(
    friends.map((friend) => [friend.friendGroupId, friend]),
  )
  if (row.title.trim().length < 2) issues.push({ code: 'missingTitle' })
  if (!isValidImportAmount(row.amount)) {
    issues.push({ code: 'invalidAmount' })
  }
  if (!isValidImportDate(row.expenseDate)) issues.push({ code: 'invalidDate' })
  if (isSettlementCategory(row.category)) {
    issues.push({ code: 'settlementCategory' })
  }
  const rawCurrency = row.currency?.trim() ?? ''
  if (!rawCurrency) issues.push({ code: 'missingCurrency' })
  const involvedFriends = new Map<string, SharedExpenseImportFriend>()
  let unmapped = false
  for (const share of [...row.paidBy, ...row.paidFor]) {
    const choice = mappings[share.sourceParticipantId]
    if (!choice) {
      unmapped = true
      continue
    }
    if (choice.mode === 'FRIEND') {
      const friend = friendsById.get(choice.friendGroupId)
      if (friend) involvedFriends.set(friend.friendGroupId, friend)
    }
  }
  if (unmapped) issues.push({ code: 'unmappedParticipant' })
  if (involvedFriends.size === 0) {
    issues.push({ code: 'noFriend' })
  } else if (rawCurrency) {
    const involved = [...involvedFriends.values()]
    const sourceCode = resolveCurrencyCode(rawCurrency)
    const sourceCatalog = sourceCode ? getCurrency(sourceCode) : undefined
    if (sourceCatalog) {
      const sourceCurrency = {
        currency: sourceCatalog.symbol,
        currencyCode: sourceCatalog.code,
      }
      const incompatibleFriend = involved.find((friend) => {
        const friendCurrency = {
          currency: friend.currency,
          currencyCode: friend.currencyCode,
        }
        if (sameCurrencyIdentity(friendCurrency, sourceCurrency)) return false
        return !isSupportedCurrencyCode(friend.currencyCode)
      })
      if (incompatibleFriend) {
        issues.push({
          code: 'currencyMismatch',
          params: {
            currency: rawCurrency,
            friendCurrency:
              incompatibleFriend.currencyCode ?? incompatibleFriend.currency,
          },
        })
      }
    } else {
      const matchingFriend = involved.find((friend) =>
        currencyMatchesFriend(rawCurrency, friend),
      )
      if (!matchingFriend) {
        const firstFriend = involved[0]!
        issues.push({
          code: 'currencyMismatch',
          params: {
            currency: rawCurrency,
            friendCurrency: firstFriend.currencyCode ?? firstFriend.currency,
          },
        })
      } else {
        const ledgerCurrency = {
          currency: matchingFriend.currency,
          currencyCode: matchingFriend.currencyCode,
        }
        const incompatibleFriend = involved.find(
          (friend) =>
            !sameCurrencyIdentity(
              { currency: friend.currency, currencyCode: friend.currencyCode },
              ledgerCurrency,
            ),
        )
        if (incompatibleFriend) {
          issues.push({
            code: 'currencyMismatch',
            params: {
              currency: rawCurrency,
              friendCurrency:
                incompatibleFriend.currencyCode ?? incompatibleFriend.currency,
            },
          })
        }
      }
    }
  }
  if (
    !validateLocalShares({
      rows: row.paidBy,
      mode: row.paidBySplitMode ?? 'BY_AMOUNT',
      amount: row.amount,
      paidBy: true,
    }) ||
    !validateLocalShares({
      rows: row.paidFor,
      mode: row.splitMode,
      amount: row.amount,
      paidBy: false,
    })
  ) {
    issues.push({ code: 'invalidShares' })
  }
  return issues
}

export function sharedExpenseImportDuplicateSignature(args: {
  rows: SharedExpenseImportRowPayload[]
  selectedRowIds: Set<string>
  mappings: SharedExpenseImportMappingChoices
}): string {
  return JSON.stringify({
    rows: args.rows
      .filter((row) => args.selectedRowIds.has(row.rowId))
      .map((row) => ({
        rowId: row.rowId,
        origin: row.source.originFingerprint,
        paidBy: row.paidBy.map(
          (share) =>
            `${share.sourceParticipantId}:${mappingValueForChoice(
              args.mappings[share.sourceParticipantId],
            )}`,
        ),
        paidFor: row.paidFor.map(
          (share) =>
            `${share.sourceParticipantId}:${mappingValueForChoice(
              args.mappings[share.sourceParticipantId],
            )}`,
        ),
      })),
  })
}

export function friendTargetLabel(friend: SharedExpenseImportFriend): string {
  const currency = friend.currencyCode ?? friend.currency
  return `${friend.name} (${currency})`
}
