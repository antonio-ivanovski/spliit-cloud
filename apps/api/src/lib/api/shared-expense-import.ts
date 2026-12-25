import { createHash } from 'node:crypto'

import { TRPCError } from '@trpc/server'

import { prisma, type Prisma } from '@spliit/db'
import {
  categoryIdSchema,
  dateOnlyInTimeZone,
  expenseApiSchema,
  getCurrency,
  isSettlementCategory,
  MAX_STORED_SHARES,
  timeZoneSchema,
  type Expense,
  type SplitMode,
} from '@spliit/domain'
import {
  resolveCurrencyCode,
  supportedCurrencyCodes,
} from '@spliit/domain/currency'

import { CREATE_OPERATIONS } from './idempotency'
import {
  createSharedExpense,
  listShareableFriends,
  startSharedExpenseDraft,
} from './shared-expenses'

export const SHARED_EXPENSE_IMPORT_PROVIDER = 'SHARED_EXPENSE_CSV'
export const SHARED_EXPENSE_IMPORT_KEY_DOMAIN =
  'spliit:shared-expense-import:v1'

export type SharedExpenseImportShareMode = Exclude<SplitMode, 'ITEMIZED'>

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

export type SharedExpenseImportShareRow = {
  sourceParticipantId: string
  shares: number
}

export type SharedExpenseImportSourceFingerprint = {
  baseFingerprint: string
  originFingerprint: string
}

export type SharedExpenseImportRowInput = {
  rowId: string
  rowNumber: number
  source: SharedExpenseImportSourceFingerprint
  title: string
  expenseDate: string
  expenseTimeZone?: string
  amount: number
  currency: string
  category: string
  notes?: string | null
  splitMode: SharedExpenseImportShareMode
  paidBySplitMode?: SharedExpenseImportShareMode
  paidBy: SharedExpenseImportShareRow[]
  paidFor: SharedExpenseImportShareRow[]
  approvedDuplicateKeys?: string[]
}

export type SharedExpenseImportDuplicateMatchKind =
  | 'EXACT_IMPORT'
  | 'EXISTING_SHARED_EXPENSE'
  | 'CURRENT_FILE'

export type SharedExpenseImportDuplicateMatch = {
  key: string
  kind: SharedExpenseImportDuplicateMatchKind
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

export type ShareableFriendRecord = Awaited<
  ReturnType<typeof listShareableFriends>
>['friends'][number]

type MappedTarget =
  | { kind: 'SELF' }
  | {
      kind: 'FRIEND'
      friendGroupId: string
      friend: ShareableFriendRecord
      identityKey: string
    }

export type PreparedSharedExpenseImportShare = {
  sourceParticipantId: string
  target: MappedTarget
  shares: number
}

export type PreparedSharedExpenseImportRow = {
  row: SharedExpenseImportRowInput
  rowNumber: number
  expenseDate: Date
  expenseTimeZone: string
  category: Expense['category']
  ledgerCurrency: { currency: string; currencyCode: string | null }
  friendGroupIds: string[]
  involvedFriendIdentityKeys: string[]
  targetsBySourceId: Map<string, MappedTarget>
  paidBy: PreparedSharedExpenseImportShare[]
  paidFor: PreparedSharedExpenseImportShare[]
  paidBySplitMode: SharedExpenseImportShareMode
  splitMode: SharedExpenseImportShareMode
}

export type PreparedSharedExpenseImport = {
  participants: SharedExpenseImportParticipantMapping[]
  friendsByGroupId: Map<string, ShareableFriendRecord>
  mappingBySourceId: Map<string, MappedTarget>
  rows: PreparedSharedExpenseImportRow[]
  friendGroupIdsByRowId: Map<string, string[]>
}

export class SharedExpenseImportDuplicateError extends Error {
  constructor(
    readonly conflicts: Array<{
      rowId: string
      rowNumber: number
      matchKeys: string[]
    }>,
  ) {
    super(
      `Some selected rows have new or unapproved duplicate matches (rows ${conflicts
        .map((conflict) => conflict.rowNumber)
        .join(', ')}). Review them and retry.`,
    )
    this.name = 'SharedExpenseImportDuplicateError'
  }
}

const SHARE_MODES: ReadonlySet<string> = new Set([
  'EVENLY',
  'BY_SHARES',
  'BY_PERCENTAGE',
  'BY_AMOUNT',
])

const MIN_IMPORT_AMOUNT = -2_147_483_648
const MAX_IMPORT_AMOUNT = 2_147_483_647

function isSupportedCurrencyCode(code: string | null | undefined): boolean {
  const normalized = code?.trim().toUpperCase()
  return Boolean(
    normalized &&
    (supportedCurrencyCodes as readonly string[]).includes(normalized),
  )
}

function isSupportedImportAmount(amount: number): boolean {
  return (
    Number.isInteger(amount) &&
    amount !== 0 &&
    amount >= MIN_IMPORT_AMOUNT &&
    amount <= MAX_IMPORT_AMOUNT
  )
}

function rowImportError(
  rowNumber: number,
  field: string,
  message: string,
): TRPCError {
  return new TRPCError({
    code: 'BAD_REQUEST',
    message: `Row ${rowNumber}: ${message}`,
    cause: {
      code: 'SHARED_EXPENSE_IMPORT_INVALID_ROW',
      params: { rowNumber, field },
    },
  })
}

function mappingImportError(
  sourceParticipantId: string,
  message: string,
): TRPCError {
  return new TRPCError({
    code: 'BAD_REQUEST',
    message,
    cause: {
      code: 'SHARED_EXPENSE_IMPORT_INVALID_PARTICIPANT',
      params: { sourceParticipantId },
    },
  })
}

function normalizedName(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase()
}

function friendIdentityKey(friend: {
  accountId: string | null
  friendGroupId: string
  pending: boolean
}): string {
  if (!friend.pending && friend.accountId) return `account:${friend.accountId}`
  return `pending:${friend.friendGroupId}`
}

function normalizedCurrencyToken(value: string): string {
  return value.trim().toUpperCase()
}

function currencyMatchesFriend(
  rawCurrency: string,
  friend: Pick<ShareableFriendRecord, 'currency' | 'currencyCode'>,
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

function currencyMatchesLedger(
  rawCurrency: string,
  ledger: { currency: string; currencyCode: string | null },
): boolean {
  return currencyMatchesFriend(rawCurrency, {
    currency: ledger.currency,
    currencyCode: ledger.currencyCode,
  })
}

function sameLedgerCurrency(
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

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/

function validUtcDateParts(
  year: number,
  month: number,
  day: number,
): Date | null {
  const date = new Date(Date.UTC(year, month - 1, day, 12))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null
  }
  return date
}

function parseImportExpenseDate(
  value: string,
  rowNumber: number,
): { expenseDate: Date; expenseTimeZone: string } {
  const trimmed = value.trim()
  const dateOnly = DATE_ONLY_RE.exec(trimmed)
  if (dateOnly) {
    const date = validUtcDateParts(
      Number(dateOnly[1]),
      Number(dateOnly[2]),
      Number(dateOnly[3]),
    )
    if (!date) {
      throw rowImportError(rowNumber, 'expenseDate', 'Invalid expense date')
    }
    return { expenseDate: date, expenseTimeZone: 'UTC' }
  }
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) {
    throw rowImportError(rowNumber, 'expenseDate', 'Invalid expense date')
  }
  const prefix = ISO_DATE_PREFIX_RE.exec(trimmed)
  if (prefix) {
    const prefixDate = validUtcDateParts(
      Number(prefix[1]),
      Number(prefix[2]),
      Number(prefix[3]),
    )
    if (!prefixDate) {
      throw rowImportError(rowNumber, 'expenseDate', 'Invalid expense date')
    }
  }
  const date = validUtcDateParts(
    parsed.getUTCFullYear(),
    parsed.getUTCMonth() + 1,
    parsed.getUTCDate(),
  )
  if (!date) {
    throw rowImportError(rowNumber, 'expenseDate', 'Invalid expense date')
  }
  return { expenseDate: date, expenseTimeZone: 'UTC' }
}

function validateShareRows(args: {
  rowNumber: number
  field: 'paidBy' | 'paidFor'
  mode: SharedExpenseImportShareMode
  rows: SharedExpenseImportShareRow[]
  amount: number
  allowNegative?: boolean
}): void {
  const { rowNumber, field, mode, rows, amount, allowNegative = false } = args
  if (!Array.isArray(rows) || rows.length === 0) {
    throw rowImportError(
      rowNumber,
      field,
      `${field} must have at least one row`,
    )
  }
  const seen = new Set<string>()
  let sum = 0
  for (const row of rows) {
    if (!row.sourceParticipantId?.trim()) {
      throw rowImportError(rowNumber, field, `${field} participant is required`)
    }
    if (seen.has(row.sourceParticipantId)) {
      throw rowImportError(
        rowNumber,
        field,
        `Duplicate participant in ${field}: ${row.sourceParticipantId}`,
      )
    }
    seen.add(row.sourceParticipantId)
    if (!Number.isInteger(row.shares)) {
      throw rowImportError(
        rowNumber,
        field,
        `${field} shares must be an integer`,
      )
    }
    if (mode === 'BY_SHARES') {
      if (row.shares < 1 || row.shares > MAX_STORED_SHARES) {
        throw rowImportError(
          rowNumber,
          field,
          `${field} shares are outside the supported range`,
        )
      }
    } else if (mode === 'BY_AMOUNT' && allowNegative) {
      if (row.shares === 0) {
        throw rowImportError(rowNumber, field, `${field} shares cannot be zero`)
      }
    } else if (row.shares <= 0) {
      throw rowImportError(rowNumber, field, `${field} shares must be positive`)
    }
    sum += row.shares
  }
  if (mode === 'BY_AMOUNT' && sum !== amount) {
    throw rowImportError(
      rowNumber,
      field,
      `${field} shares must add up to the expense amount`,
    )
  }
  if (mode === 'BY_PERCENTAGE' && sum !== 10_000) {
    throw rowImportError(
      rowNumber,
      field,
      `${field} percentages must add up to 100%`,
    )
  }
}

/**
 * Validate and normalize an import batch before any draft or expense is
 * created. Throws TRPCError(BAD_REQUEST) with a row-scoped cause code for any
 * invalid amount, date, currency, split, or participant mapping.
 */
export function prepareSharedExpenseImport(args: {
  participants: SharedExpenseImportParticipantMapping[]
  rows: SharedExpenseImportRowInput[]
  friends: ShareableFriendRecord[]
  accountId: string
}): PreparedSharedExpenseImport {
  const { participants, rows, friends, accountId } = args
  if (rows.length === 0) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Select at least one shared expense to import',
      cause: { code: 'SHARED_EXPENSE_IMPORT_NO_ROWS', params: {} },
    })
  }

  const friendsByGroupId = new Map(
    friends.map((friend) => [friend.friendGroupId, friend]),
  )
  const seenSourceIds = new Set<string>()
  const seenFriendGroupIds = new Set<string>()
  const seenRowIds = new Set<string>()
  const seenRowNumbers = new Set<number>()
  const seenOriginFingerprints = new Set<string>()
  let selfMappingCount = 0
  const mappingBySourceId = new Map<
    string,
    { sourceName: string; target: MappedTarget; order: number }
  >()
  const mappingOrderBySourceId = new Map<string, number>()
  participants.forEach((mapping, index) => {
    if (!mapping.sourceParticipantId.trim()) {
      throw mappingImportError(
        mapping.sourceParticipantId,
        'Source participant ID is required',
      )
    }
    if (seenSourceIds.has(mapping.sourceParticipantId)) {
      throw mappingImportError(
        mapping.sourceParticipantId,
        'Duplicate source participant mapping',
      )
    }
    seenSourceIds.add(mapping.sourceParticipantId)
    mappingOrderBySourceId.set(mapping.sourceParticipantId, index)
    if (!mapping.sourceName.trim()) {
      throw mappingImportError(
        mapping.sourceParticipantId,
        'Participant name is empty',
      )
    }
    if (mapping.mode === 'SELF') {
      selfMappingCount += 1
      if (selfMappingCount > 1) {
        throw mappingImportError(
          mapping.sourceParticipantId,
          'Only one source participant can be mapped to you',
        )
      }
      mappingBySourceId.set(mapping.sourceParticipantId, {
        sourceName: mapping.sourceName,
        target: { kind: 'SELF' },
        order: index,
      })
      return
    }
    if (!mapping.friendGroupId?.trim()) {
      throw mappingImportError(
        mapping.sourceParticipantId,
        'Choose a friend ledger for this participant',
      )
    }
    if (seenFriendGroupIds.has(mapping.friendGroupId)) {
      throw mappingImportError(
        mapping.sourceParticipantId,
        'Two source participants cannot map to the same friend ledger',
      )
    }
    const friend = friendsByGroupId.get(mapping.friendGroupId)
    if (!friend) {
      throw mappingImportError(
        mapping.sourceParticipantId,
        'Choose an active or pending friend ledger for this participant',
      )
    }
    if (friend.accountId === accountId) {
      throw mappingImportError(
        mapping.sourceParticipantId,
        'Map yourself with the You option instead of a friend ledger',
      )
    }
    seenFriendGroupIds.add(mapping.friendGroupId)
    mappingBySourceId.set(mapping.sourceParticipantId, {
      sourceName: mapping.sourceName,
      target: {
        kind: 'FRIEND',
        friendGroupId: friend.friendGroupId,
        friend,
        identityKey: friendIdentityKey(friend),
      },
      order: index,
    })
  })

  const preparedRows: PreparedSharedExpenseImportRow[] = []
  const friendGroupIdsByRowId = new Map<string, string[]>()

  for (const row of rows) {
    const rowNumber = row.rowNumber
    if (!row.rowId.trim()) {
      throw rowImportError(rowNumber, 'rowId', 'Row ID is required')
    }
    if (!Number.isInteger(rowNumber) || rowNumber <= 0) {
      throw rowImportError(rowNumber, 'rowNumber', 'Row number is invalid')
    }
    if (seenRowIds.has(row.rowId)) {
      throw rowImportError(rowNumber, 'rowId', 'Row ID is duplicated')
    }
    if (seenRowNumbers.has(rowNumber)) {
      throw rowImportError(rowNumber, 'rowNumber', 'Row number is duplicated')
    }
    for (const [field, fingerprint] of [
      ['baseFingerprint', row.source.baseFingerprint],
      ['originFingerprint', row.source.originFingerprint],
    ] as const) {
      if (!/^[0-9a-f]{64}$/.test(fingerprint)) {
        throw rowImportError(rowNumber, field, 'Row fingerprint is invalid')
      }
    }
    if (seenOriginFingerprints.has(row.source.originFingerprint)) {
      throw rowImportError(
        rowNumber,
        'originFingerprint',
        'Origin fingerprint is duplicated',
      )
    }
    seenRowIds.add(row.rowId)
    seenRowNumbers.add(rowNumber)
    seenOriginFingerprints.add(row.source.originFingerprint)
    const title = row.title.trim()
    if (title.length < 2) {
      throw rowImportError(
        rowNumber,
        'title',
        'Title needs at least two characters',
      )
    }
    if (!isSupportedImportAmount(row.amount)) {
      throw rowImportError(
        rowNumber,
        'amount',
        'Shared expenses require a non-zero amount within the supported range',
      )
    }
    const categoryParsed = categoryIdSchema.safeParse(row.category)
    if (!categoryParsed.success) {
      throw rowImportError(rowNumber, 'category', 'Unknown category')
    }
    if (isSettlementCategory(categoryParsed.data)) {
      throw rowImportError(
        rowNumber,
        'category',
        'Settlement expenses cannot be imported as shared expenses',
      )
    }
    const rawCurrency = typeof row.currency === 'string' ? row.currency : ''
    if (!rawCurrency.trim()) {
      throw rowImportError(rowNumber, 'currency', 'Currency is required')
    }
    const { expenseDate } = parseImportExpenseDate(
      String(row.expenseDate),
      rowNumber,
    )
    const expenseTimeZoneRaw =
      typeof row.expenseTimeZone === 'string' && row.expenseTimeZone.trim()
        ? row.expenseTimeZone.trim()
        : 'UTC'
    const parsedTimeZone = timeZoneSchema.safeParse(expenseTimeZoneRaw)
    if (!parsedTimeZone.success) {
      throw rowImportError(rowNumber, 'expenseTimeZone', 'Invalid time zone')
    }
    const splitMode = row.splitMode
    if (!SHARE_MODES.has(splitMode)) {
      throw rowImportError(rowNumber, 'splitMode', 'Unsupported split mode')
    }
    const paidBySplitMode = row.paidBySplitMode ?? 'BY_AMOUNT'
    if (!SHARE_MODES.has(paidBySplitMode)) {
      throw rowImportError(
        rowNumber,
        'paidBySplitMode',
        'Unsupported payer split mode',
      )
    }

    validateShareRows({
      rowNumber,
      field: 'paidBy',
      mode: paidBySplitMode,
      rows: row.paidBy,
      amount: row.amount,
      allowNegative: true,
    })
    validateShareRows({
      rowNumber,
      field: 'paidFor',
      mode: splitMode,
      rows: row.paidFor,
      amount: row.amount,
    })

    const resolveTarget = (
      sourceId: string,
      field: 'paidBy' | 'paidFor',
    ): MappedTarget => {
      const resolved = mappingBySourceId.get(sourceId)
      if (!resolved) {
        throw rowImportError(
          rowNumber,
          field,
          `Missing participant mapping for ${sourceId}`,
        )
      }
      return resolved.target
    }

    const toResolvedRows = (
      rowsToMap: SharedExpenseImportShareRow[],
      field: 'paidBy' | 'paidFor',
    ) => {
      const resolved: PreparedSharedExpenseImportShare[] = []
      for (const share of rowsToMap) {
        resolved.push({
          sourceParticipantId: share.sourceParticipantId,
          target: resolveTarget(share.sourceParticipantId, field),
          shares: share.shares,
        })
      }
      return resolved
    }

    const paidBy = toResolvedRows(row.paidBy, 'paidBy')
    const paidFor = toResolvedRows(row.paidFor, 'paidFor')

    const friendTargets = new Map<
      string,
      { friendGroupId: string; friend: ShareableFriendRecord; order: number }
    >()
    for (const entry of [...paidBy, ...paidFor]) {
      if (entry.target.kind !== 'FRIEND') continue
      if (!friendTargets.has(entry.target.friendGroupId)) {
        friendTargets.set(entry.target.friendGroupId, {
          friendGroupId: entry.target.friendGroupId,
          friend: entry.target.friend,
          order:
            mappingOrderBySourceId.get(entry.sourceParticipantId) ??
            Number.MAX_SAFE_INTEGER,
        })
      }
    }
    if (friendTargets.size === 0) {
      throw rowImportError(
        rowNumber,
        'paidFor',
        'A shared expense import row must include at least one friend',
      )
    }
    const orderedFriends = [...friendTargets.values()].sort(
      (left, right) =>
        left.order - right.order ||
        left.friendGroupId.localeCompare(right.friendGroupId),
    )
    const sourceCode = resolveCurrencyCode(rawCurrency)
    const sourceCatalogCurrency = sourceCode
      ? getCurrency(sourceCode)
      : undefined
    let matchingFriend: (typeof orderedFriends)[number] | undefined
    let ledgerCurrency: { currency: string; currencyCode: string | null }
    if (sourceCatalogCurrency) {
      ledgerCurrency = {
        currency: sourceCatalogCurrency.symbol,
        currencyCode: sourceCatalogCurrency.code,
      }
      matchingFriend = orderedFriends.find((entry) =>
        sameLedgerCurrency(
          {
            currency: entry.friend.currency,
            currencyCode: entry.friend.currencyCode,
          },
          ledgerCurrency,
        ),
      )
    } else {
      matchingFriend = orderedFriends.find((entry) =>
        currencyMatchesFriend(rawCurrency, entry.friend),
      )
      if (!matchingFriend) {
        throw rowImportError(
          rowNumber,
          'currency',
          `Currency ${rawCurrency.trim()} is not supported`,
        )
      }
      ledgerCurrency = {
        currency: matchingFriend.friend.currency,
        currencyCode: matchingFriend.friend.currencyCode,
      }
    }
    const preferredFriend = matchingFriend ?? orderedFriends[0]!
    for (const entry of orderedFriends) {
      const friendCurrency = {
        currency: entry.friend.currency,
        currencyCode: entry.friend.currencyCode,
      }
      if (sameLedgerCurrency(friendCurrency, ledgerCurrency)) continue
      if (
        !isSupportedCurrencyCode(ledgerCurrency.currencyCode) ||
        !isSupportedCurrencyCode(friendCurrency.currencyCode)
      ) {
        throw rowImportError(
          rowNumber,
          'currency',
          `Currency ${rawCurrency.trim()} cannot be used with ${entry.friend.name}'s ledger currency (${entry.friend.currencyCode ?? entry.friend.currency})`,
        )
      }
    }
    const orderedRowFriends = [
      preferredFriend,
      ...orderedFriends.filter(
        (entry) => entry.friendGroupId !== preferredFriend.friendGroupId,
      ),
    ]
    const friendGroupIds = orderedRowFriends.map((entry) => entry.friendGroupId)
    const involvedFriendIdentityKeys = [
      ...new Set(
        orderedFriends.map((entry) => friendIdentityKey(entry.friend)),
      ),
    ].sort()

    const targetsBySourceId = new Map<string, MappedTarget>()
    for (const mapping of participants) {
      const resolved = mappingBySourceId.get(mapping.sourceParticipantId)
      if (!resolved) continue
      targetsBySourceId.set(mapping.sourceParticipantId, resolved.target)
    }

    preparedRows.push({
      row,
      rowNumber,
      expenseDate,
      expenseTimeZone: parsedTimeZone.data,
      category: categoryParsed.data,
      ledgerCurrency,
      friendGroupIds,
      involvedFriendIdentityKeys,
      targetsBySourceId,
      paidBy,
      paidFor,
      paidBySplitMode,
      splitMode,
    })
    friendGroupIdsByRowId.set(row.rowId, friendGroupIds)
  }

  return {
    participants: participants.map((mapping) => ({ ...mapping })),
    friendsByGroupId,
    mappingBySourceId: new Map(
      [...mappingBySourceId.entries()].map(([sourceId, mapped]) => [
        sourceId,
        mapped.target,
      ]),
    ),
    rows: preparedRows,
    friendGroupIdsByRowId,
  }
}

export function sharedExpenseImportKey(
  accountId: string,
  originFingerprint: string,
): string {
  return createHash('sha256')
    .update(`${SHARED_EXPENSE_IMPORT_KEY_DOMAIN}\0`)
    .update(accountId)
    .update('\0')
    .update(originFingerprint)
    .digest('hex')
}

export function deriveSharedExpenseImportRowRequestId(args: {
  importRequestId: string
  stage: 'draft' | 'create'
  rowId: string
}): string {
  const hash = createHash('sha256')
    .update('spliit:shared-expense-import-request:')
    .update(args.stage)
    .update('\0')
    .update(args.importRequestId)
    .update('\0')
    .update(args.rowId)
    .digest()
  hash[6] = (hash[6]! & 0x0f) | 0x40
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

type DuplicateExpenseCandidate = {
  id: string
  title: string
  expenseDate: Date
  expenseTimeZone: string
  amount: number
  originalAmount: number | null
  originalCurrency: string | null
  ledger: { currency: string; currencyCode: string | null }
  sharedExpense: {
    id: string
    participants: Array<{
      accountId: string | null
      pendingFriendGroupId: string | null
      removedAt: Date | null
    }>
  } | null
}

const duplicateCandidateSelect = {
  id: true,
  title: true,
  expenseDate: true,
  expenseTimeZone: true,
  amount: true,
  originalAmount: true,
  originalCurrency: true,
  ledger: { select: { currency: true, currencyCode: true } },
  sharedExpense: {
    select: {
      id: true,
      participants: {
        select: {
          accountId: true,
          pendingFriendGroupId: true,
          removedAt: true,
        },
      },
    },
  },
} satisfies Prisma.ExpenseSelect

function existingSharedExpenseIdentityKeys(
  candidate: DuplicateExpenseCandidate,
  accountId: string,
): string[] {
  const keys = new Set<string>()
  for (const participant of candidate.sharedExpense?.participants ?? []) {
    if (participant.removedAt != null) continue
    if (participant.pendingFriendGroupId) {
      keys.add(`pending:${participant.pendingFriendGroupId}`)
    } else if (participant.accountId && participant.accountId !== accountId) {
      keys.add(`account:${participant.accountId}`)
    }
  }
  return [...keys].sort()
}

function duplicateMatchFromCandidate(
  candidate: DuplicateExpenseCandidate,
  kind: 'EXACT_IMPORT' | 'EXISTING_SHARED_EXPENSE',
): SharedExpenseImportDuplicateMatch {
  const currency =
    candidate.originalCurrency ?? candidate.ledger.currencyCode ?? null
  return {
    key: `${kind}:${candidate.id}`,
    kind,
    expenseId: candidate.id,
    sourceRowId: null,
    title: candidate.title,
    expenseDate: dateOnlyInTimeZone(
      candidate.expenseDate,
      candidate.expenseTimeZone,
    )
      .toISOString()
      .slice(0, 10),
    amount: candidate.originalAmount ?? candidate.amount,
    currency,
  }
}

function rowCurrencyForDuplicateIdentity(row: SharedExpenseImportRowInput) {
  return row.currency.trim()
}

function rowDateForDuplicateIdentity(row: SharedExpenseImportRowInput) {
  try {
    const { expenseDate } = parseImportExpenseDate(
      String(row.expenseDate),
      row.rowNumber,
    )
    return dateOnlyInTimeZone(expenseDate, 'UTC').toISOString().slice(0, 10)
  } catch {
    return null
  }
}

function rowFriendIdentityKeys(args: {
  row: SharedExpenseImportRowInput
  mappingBySourceId: Map<string, MappedTarget>
}): string[] | null {
  const keys = new Set<string>()
  for (const share of [...args.row.paidBy, ...args.row.paidFor]) {
    const mapped = args.mappingBySourceId.get(share.sourceParticipantId)
    if (!mapped) return null
    if (mapped.kind === 'FRIEND') keys.add(mapped.identityKey)
  }
  return keys.size > 0 ? [...keys].sort() : null
}

function rowMatchesExistingCandidate(args: {
  row: SharedExpenseImportRowInput
  dateIso: string | null
  friendIdentityKeys: string[] | null
  candidate: DuplicateExpenseCandidate
  accountId: string
}): boolean {
  const { row, dateIso, friendIdentityKeys, candidate, accountId } = args
  if (!dateIso || !friendIdentityKeys) return false
  if (normalizedName(row.title) !== normalizedName(candidate.title)) {
    return false
  }
  if (
    dateOnlyInTimeZone(candidate.expenseDate, candidate.expenseTimeZone)
      .toISOString()
      .slice(0, 10) !== dateIso
  ) {
    return false
  }
  const rowCurrency = rowCurrencyForDuplicateIdentity(row)
  const amountMatches =
    (candidate.amount === row.amount &&
      currencyMatchesLedger(rowCurrency, candidate.ledger)) ||
    (candidate.originalAmount === row.amount &&
      candidate.originalCurrency != null &&
      normalizedCurrencyToken(candidate.originalCurrency) ===
        normalizedCurrencyToken(rowCurrency))
  if (!amountMatches) return false
  const existingKeys = existingSharedExpenseIdentityKeys(candidate, accountId)
  if (existingKeys.length !== friendIdentityKeys.length) return false
  return existingKeys.every((key, index) => key === friendIdentityKeys[index])
}

function dateBoundsForRows(
  rows: SharedExpenseImportRowInput[],
): { gte: Date; lt: Date } | null {
  const times: number[] = []
  for (const row of rows) {
    const dateIso = rowDateForDuplicateIdentity(row)
    if (!dateIso) continue
    const time = new Date(`${dateIso}T12:00:00.000Z`).getTime()
    if (Number.isFinite(time)) times.push(time)
  }
  if (times.length === 0) return null
  const day = 24 * 60 * 60 * 1000
  return {
    gte: new Date(Math.min(...times) - day),
    lt: new Date(Math.max(...times) + 2 * day),
  }
}

type ExistingImportProvenanceRow = {
  importKey: string
  meta: unknown
  expense: DuplicateExpenseCandidate
}

type DatabaseClient = Prisma.TransactionClient | typeof prisma

/**
 * Find exact re-imports, similar existing shared expenses, and in-file
 * duplicates.
 */
export async function findSharedExpenseImportDuplicates(
  args: {
    accountId: string
    rows: SharedExpenseImportRowInput[]
    participants: SharedExpenseImportParticipantMapping[]
    friends?: ShareableFriendRecord[]
    currentImportRequestId?: string
  },
  client: DatabaseClient = prisma,
): Promise<{ rows: SharedExpenseImportDuplicateResult[] }> {
  const { accountId, rows, participants } = args
  if (rows.length === 0) return { rows: [] }
  const friends =
    args.friends ?? (await listShareableFriends(accountId)).friends
  const friendsByGroupId = new Map(
    friends.map((friend) => [friend.friendGroupId, friend]),
  )
  const mappingBySourceId = new Map<string, MappedTarget>()
  for (const mapping of participants) {
    if (mapping.mode === 'SELF') {
      mappingBySourceId.set(mapping.sourceParticipantId, { kind: 'SELF' })
      continue
    }
    const friend = friendsByGroupId.get(mapping.friendGroupId)
    if (!friend) continue
    mappingBySourceId.set(mapping.sourceParticipantId, {
      kind: 'FRIEND',
      friendGroupId: friend.friendGroupId,
      friend,
      identityKey: friendIdentityKey(friend),
    })
  }

  const importKeys = rows.map((row) =>
    sharedExpenseImportKey(accountId, row.source.originFingerprint),
  )
  const provenanceRows = (await client.expenseFileImportSource.findMany({
    where: {
      provider: SHARED_EXPENSE_IMPORT_PROVIDER,
      importedByAccountId: accountId,
      importKey: { in: importKeys },
    },
    select: {
      importKey: true,
      meta: true,
      expense: { select: duplicateCandidateSelect },
    },
  })) as ExistingImportProvenanceRow[]
  const importedByKey = new Map<string, ExistingImportProvenanceRow[]>()
  for (const row of provenanceRows) {
    const list = importedByKey.get(row.importKey) ?? []
    list.push(row)
    importedByKey.set(row.importKey, list)
  }

  const bounds = dateBoundsForRows(rows)
  const wantedAmounts = [
    ...new Set(rows.map((row) => row.amount).filter(Number.isInteger)),
  ]
  const candidatesByIdentity = new Map<string, DuplicateExpenseCandidate[]>()
  if (bounds && wantedAmounts.length > 0) {
    const candidates = (await client.expense.findMany({
      where: {
        expenseDate: { gte: bounds.gte, lt: bounds.lt },
        OR: [
          { amount: { in: wantedAmounts } },
          { originalAmount: { in: wantedAmounts } },
        ],
        sharedExpense: {
          is: {
            expenseId: { not: null },
            createdByAccountId: accountId,
          },
        },
      },
      select: duplicateCandidateSelect,
    })) as DuplicateExpenseCandidate[]
    for (const candidate of candidates) {
      for (const identityKey of existingSharedExpenseIdentityKeys(
        candidate,
        accountId,
      )) {
        const list = candidatesByIdentity.get(identityKey) ?? []
        list.push(candidate)
        candidatesByIdentity.set(identityKey, list)
      }
    }
  }

  const firstRowByBaseFingerprint = new Map<string, string>()
  const resultRows = rows.map((row, index) => {
    const matches: SharedExpenseImportDuplicateMatch[] = []
    const seenExpenseIds = new Set<string>()
    const ignoredExpenseIds = new Set<string>()
    for (const provenance of importedByKey.get(importKeys[index]!) ?? []) {
      const meta =
        provenance.meta && typeof provenance.meta === 'object'
          ? (provenance.meta as {
              importRequestId?: unknown
              rowId?: unknown
            })
          : null
      if (
        args.currentImportRequestId &&
        meta?.importRequestId === args.currentImportRequestId &&
        (meta.rowId === undefined || meta.rowId === row.rowId)
      ) {
        ignoredExpenseIds.add(provenance.expense.id)
        continue
      }
      if (seenExpenseIds.has(provenance.expense.id)) continue
      matches.push(
        duplicateMatchFromCandidate(provenance.expense, 'EXACT_IMPORT'),
      )
      seenExpenseIds.add(provenance.expense.id)
    }

    const dateIso = rowDateForDuplicateIdentity(row)
    const friendIdentityKeys = rowFriendIdentityKeys({
      row,
      mappingBySourceId,
    })
    if (friendIdentityKeys && friendIdentityKeys.length > 0) {
      const candidateMap = new Map<string, DuplicateExpenseCandidate>()
      for (const key of friendIdentityKeys) {
        for (const candidate of candidatesByIdentity.get(key) ?? []) {
          if (ignoredExpenseIds.has(candidate.id)) continue
          candidateMap.set(candidate.id, candidate)
        }
      }
      for (const candidate of candidateMap.values()) {
        if (
          seenExpenseIds.has(candidate.id) ||
          ignoredExpenseIds.has(candidate.id)
        ) {
          continue
        }
        if (
          !rowMatchesExistingCandidate({
            row,
            dateIso,
            friendIdentityKeys,
            candidate,
            accountId,
          })
        ) {
          continue
        }
        matches.push(
          duplicateMatchFromCandidate(candidate, 'EXISTING_SHARED_EXPENSE'),
        )
        seenExpenseIds.add(candidate.id)
      }
    }

    const firstRowId = firstRowByBaseFingerprint.get(row.source.baseFingerprint)
    if (firstRowId) {
      matches.push({
        key: `CURRENT_FILE:${firstRowId}`,
        kind: 'CURRENT_FILE',
        expenseId: null,
        sourceRowId: firstRowId,
        title: null,
        expenseDate: null,
        amount: null,
        currency: null,
      })
    } else {
      firstRowByBaseFingerprint.set(row.source.baseFingerprint, row.rowId)
    }
    return { rowId: row.rowId, rowNumber: row.rowNumber, matches }
  })

  return { rows: resultRows }
}

export async function previewSharedExpenseImportDuplicates(args: {
  accountId: string
  rows: SharedExpenseImportRowInput[]
  participants: SharedExpenseImportParticipantMapping[]
}) {
  return findSharedExpenseImportDuplicates(args)
}

function resolveDraftParticipants(args: {
  row: PreparedSharedExpenseImportRow
  draft: Awaited<ReturnType<typeof startSharedExpenseDraft>>
  accountId: string
  friendsByGroupId: Map<string, ShareableFriendRecord>
}) {
  const { row, draft, accountId, friendsByGroupId } = args
  const expectedFriendGroupIds = row.friendGroupIds
  if (draft.participants.length !== expectedFriendGroupIds.length + 1) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'Shared expense draft participants do not match the imported row',
    })
  }
  const selfParticipant = draft.participants.find(
    (participant) =>
      !participant.pending && participant.accountId === accountId,
  )
  if (!selfParticipant) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Shared expense draft is missing your participant',
    })
  }
  const unusedParticipants = new Set(
    draft.participants.filter((participant) => participant !== selfParticipant),
  )
  const participantByFriendGroupId = new Map<
    string,
    (typeof draft.participants)[number]
  >()
  for (const friendGroupId of expectedFriendGroupIds) {
    const friend = friendsByGroupId.get(friendGroupId)
    if (!friend) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Selected friend ledger is no longer available',
      })
    }
    const participant = [...unusedParticipants].find((candidate) => {
      if (friend.pending) {
        return (
          candidate.pending &&
          candidate.accountId === null &&
          candidate.pendingFriendGroupId === friend.friendGroupId
        )
      }
      if (friend.accountId === null) return false
      return !candidate.pending && candidate.accountId === friend.accountId
    })
    if (!participant) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'Shared expense draft participants do not match selected friends',
      })
    }
    unusedParticipants.delete(participant)
    participantByFriendGroupId.set(friendGroupId, participant)
  }
  const destinationIdBySourceId = new Map<string, string>()
  const involvedSourceIds = new Set(
    [...row.paidBy, ...row.paidFor].map((share) => share.sourceParticipantId),
  )
  for (const sourceId of involvedSourceIds) {
    const target = row.targetsBySourceId.get(sourceId)
    if (!target) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Shared expense draft is missing a mapped participant',
      })
    }
    if (target.kind === 'SELF') {
      destinationIdBySourceId.set(sourceId, selfParticipant.id)
      continue
    }
    const participant = participantByFriendGroupId.get(target.friendGroupId)
    if (!participant) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Shared expense draft is missing a mapped friend participant',
      })
    }
    destinationIdBySourceId.set(sourceId, participant.id)
  }
  return destinationIdBySourceId
}

function buildExpenseForDraft(args: {
  row: PreparedSharedExpenseImportRow
  destinationIdBySourceId: Map<string, string>
}): Expense {
  const { row, destinationIdBySourceId } = args
  const participantFor = (sourceId: string) => {
    const destination = destinationIdBySourceId.get(sourceId)
    if (!destination) {
      throw rowImportError(
        row.rowNumber,
        'paidFor',
        `Missing participant mapping for ${sourceId}`,
      )
    }
    return destination
  }
  const rawExpense = {
    expenseDate: row.expenseDate,
    expenseTimeZone: row.expenseTimeZone,
    title: row.row.title.trim(),
    category: row.category,
    amount: row.row.amount,
    paidBySplitMode: row.paidBySplitMode,
    paidByList: row.paidBy.map((share) => ({
      participant: participantFor(share.sourceParticipantId),
      shares: share.shares,
    })),
    isMultiPayer: row.paidBy.length > 1,
    splitMode: row.splitMode,
    paidFor: row.paidFor.map((share) => ({
      participant: participantFor(share.sourceParticipantId),
      shares: share.shares,
    })),
    documents: [],
    recurrenceRule: 'NONE' as const,
    ...(row.row.notes ? { notes: row.row.notes } : {}),
  }
  const parsed = expenseApiSchema.safeParse(rawExpense)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw rowImportError(
      row.rowNumber,
      String(issue?.path?.[0] ?? 'expense'),
      issue?.message ?? 'Invalid shared expense row',
    )
  }
  return parsed.data
}

async function recordSharedExpenseImportSource(args: {
  expenseId: string
  ledgerId: string
  accountId: string
  row: SharedExpenseImportRowInput
  importRequestId: string
}) {
  await prisma.expenseFileImportSource.upsert({
    where: { expenseId: args.expenseId },
    update: {},
    create: {
      expenseId: args.expenseId,
      ledgerId: args.ledgerId,
      provider: SHARED_EXPENSE_IMPORT_PROVIDER,
      importKey: sharedExpenseImportKey(
        args.accountId,
        args.row.source.originFingerprint,
      ),
      externalIdentityHash: null,
      semanticHash: args.row.source.baseFingerprint,
      rawHash: args.row.source.originFingerprint,
      importedByAccountId: args.accountId,
      meta: {
        importRequestId: args.importRequestId,
        rowId: args.row.rowId,
        rowNumber: args.row.rowNumber,
      },
    },
  })
}

/**
 * Import shared-expense rows for the signed-in account. Rows are validated
 * before any writes, duplicate checks run before drafts are created, and each
 * row uses deterministic idempotency request ids derived from the import
 * request id so a retried request resumes without duplicating partial work.
 */
export async function importSharedExpenses(args: {
  requestId: string
  accountId: string
  participants: SharedExpenseImportParticipantMapping[]
  rows: SharedExpenseImportRowInput[]
}): Promise<SharedExpenseImportResult> {
  const { requestId, accountId, participants, rows } = args
  const { friends } = await listShareableFriends(accountId)
  const prepared = prepareSharedExpenseImport({
    participants,
    rows,
    friends,
    accountId,
  })

  const createRequestIdByRowId = new Map(
    rows.map((row) => [
      row.rowId,
      deriveSharedExpenseImportRowRequestId({
        importRequestId: requestId,
        stage: 'create',
        rowId: row.rowId,
      }),
    ]),
  )
  const completedCreateRows = ((await prisma.idempotencyRequest.findMany({
    where: {
      accountId,
      operation: CREATE_OPERATIONS.sharedExpense,
      requestId: { in: [...createRequestIdByRowId.values()] },
      completedAt: { not: null },
    },
    select: { requestId: true },
  })) ?? []) as Array<{ requestId: string }>
  const completedCreateRequestIds = new Set(
    completedCreateRows.map((row) => row.requestId),
  )

  const duplicates = await findSharedExpenseImportDuplicates(
    {
      accountId,
      rows,
      participants,
      friends,
      currentImportRequestId: requestId,
    },
    prisma,
  )
  const rowsById = new Map(rows.map((row) => [row.rowId, row]))
  const conflicts = duplicates.rows.flatMap((result) => {
    const row = rowsById.get(result.rowId)
    if (
      row &&
      completedCreateRequestIds.has(createRequestIdByRowId.get(row.rowId) ?? '')
    ) {
      return []
    }
    const approved = new Set(row?.approvedDuplicateKeys ?? [])
    const unapproved = result.matches
      .map((match) => match.key)
      .filter((key) => !approved.has(key))
    return unapproved.length === 0
      ? []
      : [
          {
            rowId: result.rowId,
            rowNumber: result.rowNumber,
            matchKeys: unapproved,
          },
        ]
  })
  if (conflicts.length > 0) {
    throw new SharedExpenseImportDuplicateError(conflicts)
  }

  const imported: SharedExpenseImportResultExpense[] = []
  for (const row of prepared.rows) {
    const draftRequestId = deriveSharedExpenseImportRowRequestId({
      importRequestId: requestId,
      stage: 'draft',
      rowId: row.row.rowId,
    })
    const createRequestId =
      createRequestIdByRowId.get(row.row.rowId) ??
      deriveSharedExpenseImportRowRequestId({
        importRequestId: requestId,
        stage: 'create',
        rowId: row.row.rowId,
      })
    const draftCurrencyCode = isSupportedCurrencyCode(
      row.ledgerCurrency.currencyCode,
    )
      ? (row.ledgerCurrency.currencyCode ?? undefined)
      : undefined
    const draft = await startSharedExpenseDraft({
      requestId: draftRequestId,
      friendGroupIds: row.friendGroupIds,
      currencyCode: draftCurrencyCode,
      accountId,
    })
    if (
      !sameLedgerCurrency(
        { currency: draft.currency, currencyCode: draft.currencyCode },
        row.ledgerCurrency,
      )
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'The shared expense draft currency does not match the imported row',
      })
    }
    const destinationIdBySourceId = resolveDraftParticipants({
      row,
      draft,
      accountId,
      friendsByGroupId: prepared.friendsByGroupId,
    })
    const expense = buildExpenseForDraft({
      row,
      destinationIdBySourceId,
    })
    const created = await createSharedExpense({
      sharedExpenseId: draft.id,
      requestId: createRequestId,
      expense,
      accountId,
    })
    await recordSharedExpenseImportSource({
      expenseId: created.expenseId,
      ledgerId: draft.ledgerId,
      accountId,
      row: row.row,
      importRequestId: requestId,
    })
    imported.push({
      rowId: row.row.rowId,
      rowNumber: row.row.rowNumber,
      sharedExpenseId: draft.id,
      expenseId: created.expenseId,
      ledgerId: draft.ledgerId,
      currency: draft.currency,
      currencyCode: draft.currencyCode,
      friendGroupIds: row.friendGroupIds,
    })
  }

  return { importedCount: imported.length, expenses: imported }
}

/** Alias used by the procedure for symmetry with group CSV imports. */
export const importSharedExpenseFile = importSharedExpenses
