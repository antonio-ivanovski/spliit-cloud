import {
  conversionMinorScale,
  getBalancesByCurrency,
  getSuggestedSettlements,
  utcTodayIso,
  type BalanceExpense,
  type SuggestedSettlement,
} from '@spliit/domain'
import { getCurrency, supportedCurrencyCodes } from '@spliit/domain/currency'

import type { CryptoFetchImpl } from '../../crypto-rates'
import {
  getCurrencyRates,
  type BatchRateResult,
  type CurrencyRateSource,
} from '../../currency-rates'
import {
  ConversionError,
  exchangeLookupDateForExpenseDate,
  toIsoDate,
} from '../../expense-conversion'
import type { FiatFetchImpl } from '../../fiat-rates'
import {
  toBalanceExpense,
  type BalanceExpenseRow,
} from '../selects/balance-expense'

/**
 * Shared-expense ledgers identify a currency by both its display `currency` and
 * optional ISO `currencyCode` (null/empty means a custom currency). FX
 * operations key ISO currencies by code and custom currencies by symbol.
 */
export type SharedExpenseCurrency = {
  currency: string
  currencyCode: string | null
}

export function normalizeSharedExpenseCurrency(currency: {
  currency: string
  currencyCode?: string | null
}): SharedExpenseCurrency {
  const code = currency.currencyCode?.trim()
  return {
    currency: currency.currency,
    currencyCode: code ? code : null,
  }
}

export function sharedExpenseCurrencyKey(
  currency: SharedExpenseCurrency,
): string {
  const normalized = normalizeSharedExpenseCurrency(currency)
  return normalized.currencyCode ?? `custom:${normalized.currency}`
}

export function sameSharedExpenseCurrency(
  left: SharedExpenseCurrency,
  right: SharedExpenseCurrency,
): boolean {
  const a = normalizeSharedExpenseCurrency(left)
  const b = normalizeSharedExpenseCurrency(right)
  if (a.currencyCode && b.currencyCode) {
    return a.currencyCode === b.currencyCode
  }
  if (!a.currencyCode && !b.currencyCode) {
    return a.currency === b.currency
  }
  return false
}

/**
 * Resolve a currency code into the ledger identity shape. Known ISO codes use
 * their catalog symbol; custom/unknown codes fall back to the code itself.
 */
export function sharedExpenseCurrencyFromCode(
  code: string,
): SharedExpenseCurrency {
  const trimmed = code.trim()
  const upper = trimmed.toUpperCase()
  const catalog = getCurrency(upper) ?? getCurrency(trimmed)
  return {
    currency: catalog?.symbol ?? trimmed,
    currencyCode: catalog?.code ?? trimmed,
  }
}

/**
 * Reconstruct the source currency identity from the canonical Expense's
 * conversion metadata (which stores the entered ISO code as `originalCurrency`)
 * and the shared ledger's currency identity for same-currency rows.
 */
export function getStoredExpenseOriginalCurrency(
  expense: Pick<BalanceExpense, 'originalCurrency' | 'conversionRate'>,
  ledger: SharedExpenseCurrency,
): SharedExpenseCurrency {
  if (expense.originalCurrency && expense.conversionRate) {
    const code = expense.originalCurrency.trim()
    if (code) return sharedExpenseCurrencyFromCode(code)
  }
  return normalizeSharedExpenseCurrency(ledger)
}

export function getBalanceExpenseOriginalCurrency(
  expense: Pick<BalanceExpense, 'originalCurrency' | 'conversionRate'>,
  ledger: SharedExpenseCurrency,
): SharedExpenseCurrency {
  return getStoredExpenseOriginalCurrency(expense, ledger)
}

/**
 * Derive pairwise obligations in the expense's entered (original) currency.
 * Uses the same NATIVE-share path as per-currency group balances so stored
 * original-amount shares are authoritative and no ledger conversion is applied
 * before pair destinations freeze their own FX rate.
 */
export function getExpenseObligationsInOriginalCurrency(
  expense: BalanceExpense,
): SuggestedSettlement[] {
  const currencyCode =
    expense.originalCurrency && expense.conversionRate
      ? expense.originalCurrency
      : null
  const balancesByCurrency = getBalancesByCurrency([expense], currencyCode)
  const buckets = Object.values(balancesByCurrency)
  return buckets[0] ? getSuggestedSettlements(buckets[0]) : []
}

export function getSharedExpenseObligationsInOriginalCurrency(
  expense: BalanceExpenseRow,
  ledger: SharedExpenseCurrency,
): {
  originalCurrency: SharedExpenseCurrency
  obligations: SuggestedSettlement[]
} {
  const balanceExpense = toBalanceExpense(expense)
  return {
    originalCurrency: getStoredExpenseOriginalCurrency(balanceExpense, ledger),
    obligations: getExpenseObligationsInOriginalCurrency(balanceExpense),
  }
}

export type SharedExpenseFxSource = 'EXCHANGE' | 'CUSTOM'

/**
 * One frozen conversion from the shared expense's original currency to a
 * destination pair-ledger currency. Rates are major-unit rates applied via
 * `conversionMinorScale`; the stored lookup/as-of dates keep historical edits
 * reproducible without querying live FX on read.
 */
export type SharedExpenseFxSnapshot = {
  from: SharedExpenseCurrency
  to: SharedExpenseCurrency
  /** 1 major unit of `from` expressed in major units of `to`. */
  rate: number
  source: SharedExpenseFxSource
  /** FX lookup date (UTC, future dates clamped to today). */
  lookupDate: string
  /** Provider quote date, or `lookupDate` for manual rates. */
  asOfDate: string
  /**
   * Requested UTC expense date when it was frozen ahead of its lookup date
   * (future-date clamping). Preserved across UTC day changes so an unchanged
   * future expense keeps its frozen rate until the expense date changes.
   */
  expenseDate?: string
  /** Provider quote provenance for EXCHANGE snapshots. */
  providerSources?: CurrencyRateSource[]
  via?: string[]
}

export type StoredSharedExpenseFxSnapshots = {
  version: 1
  snapshots: SharedExpenseFxSnapshot[]
}

export type SharedExpenseFxManualRate = {
  destination: SharedExpenseCurrency
  /**
   * 1 major unit of the shared expense's original currency in destination major
   * units.
   */
  rate: number
}

export type SharedExpenseFxServiceOptions = {
  fetchImpl?: FiatFetchImpl
  cryptoFetchImpl?: CryptoFetchImpl
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function readCurrency(value: unknown): SharedExpenseCurrency | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record.currency !== 'string') return null
  const rawCode = record.currencyCode
  if (
    rawCode !== undefined &&
    rawCode !== null &&
    typeof rawCode !== 'string'
  ) {
    return null
  }
  return normalizeSharedExpenseCurrency({
    currency: record.currency,
    currencyCode: typeof rawCode === 'string' ? rawCode : null,
  })
}

function readProviderSources(value: unknown): CurrencyRateSource[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const valid: CurrencyRateSource[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return undefined
    const record = entry as Record<string, unknown>
    const provider = record.provider
    if (
      provider !== 'frankfurter' &&
      provider !== 'coinbase' &&
      provider !== 'fixed'
    ) {
      return undefined
    }
    if (typeof record.base !== 'string' || typeof record.target !== 'string') {
      return undefined
    }
    const source: CurrencyRateSource = {
      provider,
      base: record.base,
      target: record.target,
    }
    if (typeof record.inverted === 'boolean') {
      source.inverted = record.inverted
    }
    valid.push(source)
  }
  return valid
}

function readSnapshot(value: unknown): SharedExpenseFxSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const from = readCurrency(record.from)
  const to = readCurrency(record.to)
  if (!from || !to || sameSharedExpenseCurrency(from, to)) return null
  const rate = typeof record.rate === 'number' ? record.rate : NaN
  if (!Number.isFinite(rate) || rate <= 0) return null
  const source =
    record.source === 'EXCHANGE' || record.source === 'CUSTOM'
      ? record.source
      : null
  if (!source) return null
  if (
    typeof record.lookupDate !== 'string' ||
    !ISO_DATE_RE.test(record.lookupDate)
  ) {
    return null
  }
  const asOfDate =
    typeof record.asOfDate === 'string' && ISO_DATE_RE.test(record.asOfDate)
      ? record.asOfDate
      : record.lookupDate
  const snapshot: SharedExpenseFxSnapshot = {
    from,
    to,
    rate,
    source,
    lookupDate: record.lookupDate,
    asOfDate,
  }
  if (
    typeof record.expenseDate === 'string' &&
    ISO_DATE_RE.test(record.expenseDate)
  ) {
    snapshot.expenseDate = record.expenseDate
  }
  const providerSources = readProviderSources(record.providerSources)
  if (providerSources) snapshot.providerSources = providerSources
  if (
    Array.isArray(record.via) &&
    record.via.length > 0 &&
    record.via.every((entry): entry is string => typeof entry === 'string')
  ) {
    snapshot.via = [...record.via]
  }
  return snapshot
}

function cleanSnapshot(
  snapshot: SharedExpenseFxSnapshot,
): SharedExpenseFxSnapshot {
  const cleaned: SharedExpenseFxSnapshot = {
    from: normalizeSharedExpenseCurrency(snapshot.from),
    to: normalizeSharedExpenseCurrency(snapshot.to),
    rate: snapshot.rate,
    source: snapshot.source,
    lookupDate: snapshot.lookupDate,
    asOfDate: snapshot.asOfDate,
  }
  if (snapshot.expenseDate && ISO_DATE_RE.test(snapshot.expenseDate)) {
    cleaned.expenseDate = snapshot.expenseDate
  }
  if (snapshot.providerSources?.length) {
    cleaned.providerSources = snapshot.providerSources.map((source) => ({
      provider: source.provider,
      base: source.base,
      target: source.target,
      ...(source.inverted !== undefined ? { inverted: source.inverted } : {}),
    }))
  }
  if (snapshot.via?.length) cleaned.via = [...snapshot.via]
  return cleaned
}

/**
 * Defensive read of the `SharedExpense.fxSnapshots` JSON column. Malformed
 * entries are ignored rather than crashing historical reads; valid snapshots
 * are deduplicated by destination currency (last write wins).
 */
export function parseSharedExpenseFxSnapshots(
  value: unknown,
): SharedExpenseFxSnapshot[] {
  if (value == null) return []
  let raw: unknown = value
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw) as unknown
    } catch {
      return []
    }
  }
  let entries: unknown[]
  if (Array.isArray(raw)) {
    entries = raw
  } else if (raw && typeof raw === 'object') {
    const snapshots = (raw as Record<string, unknown>).snapshots
    entries = Array.isArray(snapshots) ? snapshots : []
  } else {
    return []
  }
  const byDestination = new Map<string, SharedExpenseFxSnapshot>()
  for (const entry of entries) {
    const snapshot = readSnapshot(entry)
    if (!snapshot) continue
    byDestination.set(sharedExpenseCurrencyKey(snapshot.to), snapshot)
  }
  return [...byDestination.values()]
}

/**
 * Canonical JSON payload for `SharedExpense.fxSnapshots`. Sorted by destination
 * for deterministic writes and cheap dirty comparison.
 */
export function serializeSharedExpenseFxSnapshots(
  snapshots: readonly SharedExpenseFxSnapshot[],
): StoredSharedExpenseFxSnapshots {
  const byDestination = new Map<string, SharedExpenseFxSnapshot>()
  for (const snapshot of snapshots) {
    const parsed = readSnapshot(snapshot)
    if (!parsed) {
      throw new ConversionError(
        'Shared expense FX snapshots must contain a positive rate and distinct source/destination currencies.',
        'RATE_NOT_POSITIVE',
      )
    }
    byDestination.set(
      sharedExpenseCurrencyKey(parsed.to),
      cleanSnapshot(parsed),
    )
  }
  return {
    version: 1,
    snapshots: [...byDestination.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, snapshot]) => snapshot),
  }
}

/**
 * Canonical stored snapshots for a write. Resolved snapshots for currently live
 * destinations are authoritative (including identity destinations, which need
 * no snapshot), while previously stored snapshots for destinations that are no
 * longer live are retained untouched so their original rates, dates and
 * provenance remain available if the destination is added again later.
 */
export function mergeSharedExpenseFxSnapshotsForPersistence(args: {
  existingSnapshots?: unknown
  /** Current live destination currencies, including identity destinations. */
  liveDestinations: readonly SharedExpenseCurrency[]
  /** Resolved snapshots for live non-identity destinations. */
  resolvedSnapshots: readonly SharedExpenseFxSnapshot[]
}): StoredSharedExpenseFxSnapshots {
  const liveKeys = new Set(
    args.liveDestinations.map((destination) =>
      sharedExpenseCurrencyKey(destination),
    ),
  )
  const retained: SharedExpenseFxSnapshot[] = []
  for (const snapshot of parseSharedExpenseFxSnapshots(
    args.existingSnapshots,
  )) {
    if (liveKeys.has(sharedExpenseCurrencyKey(snapshot.to))) continue
    retained.push(snapshot)
  }
  return serializeSharedExpenseFxSnapshots([
    ...retained,
    ...args.resolvedSnapshots,
  ])
}

export function findSharedExpenseFxSnapshot(
  snapshots: readonly SharedExpenseFxSnapshot[],
  destination: SharedExpenseCurrency,
): SharedExpenseFxSnapshot | null {
  const normalized = normalizeSharedExpenseCurrency(destination)
  const key = sharedExpenseCurrencyKey(normalized)
  for (const snapshot of snapshots) {
    if (
      sharedExpenseCurrencyKey(snapshot.to) === key &&
      sameSharedExpenseCurrency(snapshot.to, normalized)
    ) {
      return snapshot
    }
  }
  return null
}

function isSupportedIsoCurrency(code: string | null): code is string {
  return (
    code != null && (supportedCurrencyCodes as readonly string[]).includes(code)
  )
}

export type ResolveSharedExpenseFxSnapshotsArgs = {
  expenseDate: Date | string
  /** Persisted expense date before an update, when known. */
  previousExpenseDate?: Date | string | null
  originalCurrency: SharedExpenseCurrency
  /** Destination pair-ledger currencies (duplicates are collapsed). */
  destinations: readonly SharedExpenseCurrency[]
  /** Stored `fxSnapshots` JSON value for historical edit preservation. */
  existingSnapshots?: unknown
  /** Manual CUSTOM rates; override stored snapshots for matching destinations. */
  manualRates?: readonly SharedExpenseFxManualRate[]
  todayIso?: string
  fx?: SharedExpenseFxServiceOptions
  /** Set false to force provider refresh even for matching stored snapshots. */
  preserveExisting?: boolean
}

export type ResolvedSharedExpenseFxDestination = {
  destination: SharedExpenseCurrency
  /** Null when destination is identical to the original currency. */
  snapshot: SharedExpenseFxSnapshot | null
}

export type ResolveSharedExpenseFxSnapshotsResult = {
  originalCurrency: SharedExpenseCurrency
  lookupDate: string
  /** Non-identity snapshots in destination order. */
  snapshots: SharedExpenseFxSnapshot[]
  destinations: ResolvedSharedExpenseFxDestination[]
}

function manualRateMap(
  manualRates: readonly SharedExpenseFxManualRate[] | undefined,
): Map<string, SharedExpenseFxManualRate> {
  const map = new Map<string, SharedExpenseFxManualRate>()
  for (const manual of manualRates ?? []) {
    const destination = normalizeSharedExpenseCurrency(manual.destination)
    if (!Number.isFinite(manual.rate) || manual.rate <= 0) {
      throw new ConversionError(
        `CUSTOM conversion requires a positive rate for ${destination.currencyCode ?? destination.currency}.`,
        'RATE_NOT_POSITIVE',
      )
    }
    map.set(sharedExpenseCurrencyKey(destination), {
      destination,
      rate: manual.rate,
    })
  }
  return map
}

/**
 * True when a frozen snapshot is still valid for `expenseDate` even if UTC days
 * have passed since it was frozen. A future-dated expense clamps its provider
 * lookup date to "today", which changes daily; its frozen snapshot must keep
 * its original lookup date/rate while the expense date itself is unchanged.
 *
 * - An explicit previous expense date different from the current date always
 *   forces a refresh (date-change refresh).
 * - Snapshots carrying the requested `expenseDate` are valid across any UTC day
 *   for that same date.
 * - Legacy snapshots without metadata preserve their older clamped lookup date
 *   only for a future/today expense date (or when an unchanged previous date is
 *   explicitly known), while historical past-date edits still refresh on a
 *   lookup-date mismatch.
 */
export function sharedExpenseFxSnapshotMatchesExpenseDate(args: {
  snapshot: Pick<SharedExpenseFxSnapshot, 'lookupDate' | 'expenseDate'>
  expenseDate: Date | string
  previousExpenseDate?: Date | string | null
  todayIso?: string
}): boolean {
  const expenseDateIso = toIsoDate(args.expenseDate)
  const todayIso = args.todayIso ?? utcTodayIso()
  const expectedLookupDate = exchangeLookupDateForExpenseDate(
    expenseDateIso,
    todayIso,
  )
  if (!ISO_DATE_RE.test(args.snapshot.lookupDate)) return false
  if (args.previousExpenseDate != null) {
    if (toIsoDate(args.previousExpenseDate) !== expenseDateIso) return false
  }
  if (args.snapshot.expenseDate != null) {
    return (
      ISO_DATE_RE.test(args.snapshot.expenseDate) &&
      args.snapshot.expenseDate === expenseDateIso &&
      args.snapshot.lookupDate <= expectedLookupDate
    )
  }
  if (args.snapshot.lookupDate === expectedLookupDate) return true
  if (args.previousExpenseDate != null) {
    return args.snapshot.lookupDate <= expectedLookupDate
  }
  return (
    expenseDateIso >= todayIso && args.snapshot.lookupDate < expectedLookupDate
  )
}

/**
 * Resolve one frozen FX snapshot per non-identity destination currency.
 *
 * - Identity destinations (same currency as the original expense) never need a
 *   snapshot and are returned with `snapshot: null`.
 * - A manual rate wins and is recorded as CUSTOM with the expense lookup date.
 * - A matching stored snapshot (same source, destination and lookup date) is
 *   reused across historical edits unless `preserveExisting` is false.
 * - Future-dated snapshots stay frozen across UTC day changes for an unchanged
 *   expense date, but refresh when the expense date changes.
 * - Otherwise EXCHANGE rates are fetched through the existing currency-rates
 *   batch service (single provider call where possible) and frozen with the
 *   provider's rate, provenance and as-of date.
 */
export async function resolveSharedExpenseFxSnapshots(
  args: ResolveSharedExpenseFxSnapshotsArgs,
): Promise<ResolveSharedExpenseFxSnapshotsResult> {
  const originalCurrency = normalizeSharedExpenseCurrency(args.originalCurrency)
  const expenseDateIso = toIsoDate(args.expenseDate)
  const lookupDate = exchangeLookupDateForExpenseDate(
    expenseDateIso,
    args.todayIso,
  )
  const preserveSnapshot = (
    preserved: SharedExpenseFxSnapshot,
    destination: SharedExpenseCurrency,
  ): SharedExpenseFxSnapshot =>
    cleanSnapshot({
      ...preserved,
      from: originalCurrency,
      to: destination,
      ...(preserved.expenseDate == null ? { expenseDate: expenseDateIso } : {}),
    })
  const canPreserveSnapshot = (preserved: SharedExpenseFxSnapshot): boolean =>
    sharedExpenseFxSnapshotMatchesExpenseDate({
      snapshot: preserved,
      expenseDate: args.expenseDate,
      previousExpenseDate: args.previousExpenseDate,
      todayIso: args.todayIso,
    })
  const manual = manualRateMap(args.manualRates)
  const existingByDestination = new Map<string, SharedExpenseFxSnapshot>()
  for (const snapshot of parseSharedExpenseFxSnapshots(
    args.existingSnapshots,
  )) {
    existingByDestination.set(sharedExpenseCurrencyKey(snapshot.to), snapshot)
  }

  const uniqueDestinations: SharedExpenseCurrency[] = []
  const seenDestinations = new Set<string>()
  for (const candidate of args.destinations) {
    const destination = normalizeSharedExpenseCurrency(candidate)
    const key = sharedExpenseCurrencyKey(destination)
    if (seenDestinations.has(key)) continue
    seenDestinations.add(key)
    uniqueDestinations.push(destination)
  }

  const snapshotByDestination = new Map<string, SharedExpenseFxSnapshot>()
  const exchangeQueue: Array<{
    destination: SharedExpenseCurrency
    key: string
  }> = []

  for (const destination of uniqueDestinations) {
    if (sameSharedExpenseCurrency(originalCurrency, destination)) continue
    const key = sharedExpenseCurrencyKey(destination)
    const existing = existingByDestination.get(key)
    const sameCurrencies =
      existing != null &&
      sameSharedExpenseCurrency(existing.from, originalCurrency) &&
      sameSharedExpenseCurrency(existing.to, destination)
    const manualRate = manual.get(key)
    if (manualRate) {
      if (
        args.preserveExisting !== false &&
        existing &&
        sameCurrencies &&
        existing.source === 'CUSTOM' &&
        existing.rate === manualRate.rate &&
        canPreserveSnapshot(existing)
      ) {
        snapshotByDestination.set(key, preserveSnapshot(existing, destination))
        continue
      }
      snapshotByDestination.set(
        key,
        cleanSnapshot({
          from: originalCurrency,
          to: destination,
          rate: manualRate.rate,
          source: 'CUSTOM',
          lookupDate,
          asOfDate: lookupDate,
          expenseDate: expenseDateIso,
        }),
      )
      continue
    }
    if (
      args.preserveExisting !== false &&
      existing &&
      sameCurrencies &&
      canPreserveSnapshot(existing)
    ) {
      snapshotByDestination.set(key, preserveSnapshot(existing, destination))
      continue
    }
    exchangeQueue.push({ destination, key })
  }

  if (exchangeQueue.length > 0) {
    for (const { destination } of exchangeQueue) {
      if (
        !isSupportedIsoCurrency(originalCurrency.currencyCode) ||
        !isSupportedIsoCurrency(destination.currencyCode)
      ) {
        throw new ConversionError(
          `EXCHANGE requires supported ISO currency for both the shared expense (${originalCurrency.currencyCode ?? originalCurrency.currency}) and destination (${destination.currencyCode ?? destination.currency}).`,
          'INVALID_SOURCE_FOR_CURRENCY',
        )
      }
    }

    let batch: BatchRateResult[]
    try {
      batch = await getCurrencyRates(
        exchangeQueue.map(({ destination }) => ({
          date: lookupDate,
          base: originalCurrency.currencyCode!,
          target: destination.currencyCode!,
        })),
        args.fx,
      )
    } catch (err) {
      if (err instanceof ConversionError) throw err
      throw new ConversionError(
        err instanceof Error
          ? err.message
          : 'Currency rate provider unavailable',
        'PROVIDER_UNAVAILABLE',
      )
    }

    for (let index = 0; index < exchangeQueue.length; index++) {
      const { destination, key } = exchangeQueue[index]!
      const result = batch[index]
      if (!result) {
        throw new ConversionError(
          'Currency rate provider returned no result',
          'PROVIDER_UNAVAILABLE',
        )
      }
      if (!result.ok) {
        switch (result.error.code) {
          case 'UNSUPPORTED_CURRENCY':
            throw new ConversionError(
              `Unsupported currency for EXCHANGE: ${result.error.currency}`,
              'INVALID_SOURCE_FOR_CURRENCY',
            )
          case 'INVALID_DATE':
            throw new ConversionError(
              `Invalid expense date: ${result.error.date}`,
              'INVALID_DATE',
            )
          case 'RATE_NOT_FOUND':
            throw new ConversionError(
              `No exchange rate found for ${originalCurrency.currencyCode} → ${result.error.target}.`,
              'PROVIDER_UNAVAILABLE',
            )
          case 'PROVIDER_ERROR':
            throw new ConversionError(
              result.error.message,
              'PROVIDER_UNAVAILABLE',
            )
        }
      }
      const rate = result.rate.rate
      if (!Number.isFinite(rate) || rate <= 0) {
        throw new ConversionError(
          `Exchange rate provider returned a non-positive rate for ${destination.currencyCode}.`,
          'RATE_NOT_POSITIVE',
        )
      }
      snapshotByDestination.set(
        key,
        cleanSnapshot({
          from: originalCurrency,
          to: destination,
          rate,
          source: 'EXCHANGE',
          lookupDate,
          asOfDate: result.rate.asOfDate,
          expenseDate: expenseDateIso,
          ...(result.rate.sources.length > 0
            ? { providerSources: result.rate.sources }
            : {}),
          ...(result.rate.via?.length ? { via: result.rate.via } : {}),
        }),
      )
    }
  }

  const destinations: ResolvedSharedExpenseFxDestination[] =
    uniqueDestinations.map((destination) => ({
      destination,
      snapshot: sameSharedExpenseCurrency(originalCurrency, destination)
        ? null
        : (snapshotByDestination.get(sharedExpenseCurrencyKey(destination)) ??
          null),
    }))
  const snapshots: SharedExpenseFxSnapshot[] = []
  for (const destination of uniqueDestinations) {
    if (sameSharedExpenseCurrency(originalCurrency, destination)) continue
    const snapshot = snapshotByDestination.get(
      sharedExpenseCurrencyKey(destination),
    )
    if (snapshot) snapshots.push(snapshot)
  }

  return { originalCurrency, lookupDate, snapshots, destinations }
}

function convertMinorUnitsStrict(args: {
  amount: number
  rate: number
  from: SharedExpenseCurrency
  to: SharedExpenseCurrency
}): number | null {
  if (!Number.isSafeInteger(args.amount)) return null
  if (!Number.isFinite(args.rate) || args.rate <= 0) return null
  const scale = conversionMinorScale(
    args.rate,
    args.from.currencyCode ?? null,
    args.to.currencyCode ?? null,
  )
  if (!Number.isFinite(scale) || scale <= 0) return null
  const raw = args.amount * scale
  if (!Number.isFinite(raw)) return null
  const rounded = Math.round(raw)
  if (!Number.isSafeInteger(rounded)) return null
  return rounded === 0 ? 0 : rounded
}

/**
 * Lenient conversion used by balance reads: returns null when the frozen
 * snapshot is missing, mismatched, invalid, or would overflow safe integer
 * bounds, so callers can skip an unprojectable leg without calling live FX.
 */
export function tryConvertSharedExpenseObligationAmount(args: {
  amount: number
  from: SharedExpenseCurrency
  to: SharedExpenseCurrency
  snapshot?: SharedExpenseFxSnapshot | null
}): number | null {
  if (!Number.isSafeInteger(args.amount)) return null
  const from = normalizeSharedExpenseCurrency(args.from)
  const to = normalizeSharedExpenseCurrency(args.to)
  if (sameSharedExpenseCurrency(from, to)) return args.amount
  const snapshot = args.snapshot
  if (!snapshot) return null
  if (
    !sameSharedExpenseCurrency(snapshot.from, from) ||
    !sameSharedExpenseCurrency(snapshot.to, to)
  ) {
    return null
  }
  return convertMinorUnitsStrict({
    amount: args.amount,
    rate: snapshot.rate,
    from,
    to,
  })
}

/**
 * Strict conversion for writes/previews: identity pass-through keeps
 * same-currency behavior byte-for-byte; otherwise requires a matching frozen
 * snapshot and rounds each leg once with the same minor-unit scale as existing
 * expense conversions.
 */
export function convertSharedExpenseObligationAmount(args: {
  amount: number
  from: SharedExpenseCurrency
  to: SharedExpenseCurrency
  snapshot?: SharedExpenseFxSnapshot | null
}): number {
  if (!Number.isSafeInteger(args.amount)) {
    throw new ConversionError(
      'Shared expense obligation amount must be a safe integer in minor units.',
      'CURRENCY_LOOKUP_FAILED',
    )
  }
  const from = normalizeSharedExpenseCurrency(args.from)
  const to = normalizeSharedExpenseCurrency(args.to)
  if (sameSharedExpenseCurrency(from, to)) return args.amount
  const snapshot = args.snapshot
  if (!snapshot) {
    throw new ConversionError(
      `No frozen FX snapshot exists for ${from.currencyCode ?? from.currency} → ${to.currencyCode ?? to.currency}.`,
      'CURRENCY_LOOKUP_FAILED',
    )
  }
  if (
    !sameSharedExpenseCurrency(snapshot.from, from) ||
    !sameSharedExpenseCurrency(snapshot.to, to)
  ) {
    throw new ConversionError(
      `Frozen FX snapshot does not match ${from.currencyCode ?? from.currency} → ${to.currencyCode ?? to.currency}.`,
      'CURRENCY_LOOKUP_FAILED',
    )
  }
  if (!Number.isFinite(snapshot.rate) || snapshot.rate <= 0) {
    throw new ConversionError(
      'Frozen FX snapshot has a non-positive rate.',
      'RATE_NOT_POSITIVE',
    )
  }
  const converted = convertMinorUnitsStrict({
    amount: args.amount,
    rate: snapshot.rate,
    from,
    to,
  })
  if (converted == null) {
    throw new ConversionError(
      'Converted shared-expense obligation is not a safe integer amount.',
      'CURRENCY_LOOKUP_FAILED',
    )
  }
  return converted
}

export function convertSharedExpenseObligations(args: {
  obligations: readonly SuggestedSettlement[]
  from: SharedExpenseCurrency
  to: SharedExpenseCurrency
  snapshot?: SharedExpenseFxSnapshot | null
  /** Skip legs that cannot be converted instead of throwing (read fallback). */
  lenient?: boolean
}): SuggestedSettlement[] {
  const converted: SuggestedSettlement[] = []
  for (const leg of args.obligations) {
    if (leg.amount === 0) continue
    const amount = args.lenient
      ? tryConvertSharedExpenseObligationAmount({
          amount: leg.amount,
          from: args.from,
          to: args.to,
          snapshot: args.snapshot,
        })
      : convertSharedExpenseObligationAmount({
          amount: leg.amount,
          from: args.from,
          to: args.to,
          snapshot: args.snapshot,
        })
    if (amount == null || amount === 0) continue
    converted.push({ ...leg, amount })
  }
  return converted
}

export type SharedExpenseFxPreviewDestination = {
  destination: SharedExpenseCurrency
  snapshot: SharedExpenseFxSnapshot | null
  /** Obligations converted to destination minor units (identity included). */
  obligations: SuggestedSettlement[]
}

export type SharedExpenseFxPreview = {
  originalCurrency: SharedExpenseCurrency
  lookupDate: string
  snapshots: SharedExpenseFxSnapshot[]
  destinations: SharedExpenseFxPreviewDestination[]
}

function stripSharedExpenseFxSnapshotDate(
  snapshot: SharedExpenseFxSnapshot,
): SharedExpenseFxSnapshot {
  const copy = { ...snapshot }
  delete copy.expenseDate
  return copy
}

/**
 * Server preview for mixed-currency shared expenses. Takes obligations already
 * derived in the original currency (see
 * `getExpenseObligationsInOriginalCurrency`) plus the candidate destination
 * currencies and optional manual CUSTOM rates; returns the same frozen
 * snapshots a mutation would persist and each destination's converted
 * obligations without writing anything.
 */
export async function previewSharedExpenseFx(args: {
  expenseDate: Date | string
  previousExpenseDate?: Date | string | null
  originalCurrency: SharedExpenseCurrency
  obligations: readonly SuggestedSettlement[]
  destinations: readonly SharedExpenseCurrency[]
  existingSnapshots?: unknown
  manualRates?: readonly SharedExpenseFxManualRate[]
  todayIso?: string
  fx?: SharedExpenseFxServiceOptions
}): Promise<SharedExpenseFxPreview> {
  const resolved = await resolveSharedExpenseFxSnapshots({
    expenseDate: args.expenseDate,
    previousExpenseDate: args.previousExpenseDate,
    originalCurrency: args.originalCurrency,
    destinations: args.destinations,
    existingSnapshots: args.existingSnapshots,
    manualRates: args.manualRates,
    todayIso: args.todayIso,
    fx: args.fx,
  })
  return {
    originalCurrency: resolved.originalCurrency,
    lookupDate: resolved.lookupDate,
    snapshots: resolved.snapshots.map(stripSharedExpenseFxSnapshotDate),
    destinations: resolved.destinations.map(({ destination, snapshot }) => ({
      destination,
      snapshot:
        snapshot == null ? null : stripSharedExpenseFxSnapshotDate(snapshot),
      obligations: convertSharedExpenseObligations({
        obligations: args.obligations,
        from: resolved.originalCurrency,
        to: destination,
        snapshot,
      }),
    })),
  }
}
