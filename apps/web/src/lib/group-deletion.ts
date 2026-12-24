import { resolveFormattingLocale } from '@spliit/domain'

export type GroupDeletionTiming = {
  scheduledDeletionAt?: Date | string | null
}

/**
 * Normalize `scheduledDeletionAt` (Date on tRPC/IndexedDB, ISO string in
 * persisted or test fixtures) into a valid Date. Invalid values are ignored so
 * a malformed payload never renders a fake deletion banner.
 */
export function getGroupScheduledDeletionAt(
  group: GroupDeletionTiming | null | undefined,
): Date | null {
  const value = group?.scheduledDeletionAt
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function isGroupDeletionScheduled(
  group: GroupDeletionTiming | null | undefined,
): boolean {
  return getGroupScheduledDeletionAt(group) != null
}

type GroupDeletionRequesterSource = {
  deletionRequestedById?: string | null
  members?: ReadonlyArray<{
    id?: string | null
    accountId?: string | null
    account?: { name?: string | null } | null
  }>
}

/**
 * Resolve the admin who requested deletion to a display name from the group
 * roster. The stored id is the requesting account id, but either member shape
 * is accepted so the lookup survives payload redaction or older fixtures.
 */
export function getGroupDeletionRequesterName(
  group: GroupDeletionRequesterSource | null | undefined,
): string | null {
  const requesterId = group?.deletionRequestedById
  if (!requesterId) return null
  const member = group?.members?.find(
    (candidate) =>
      candidate.accountId === requesterId || candidate.id === requesterId,
  )
  const name = member?.account?.name?.trim()
  return name ? name : null
}

export function formatGroupDeletionDateTime(
  date: Date,
  locale: string,
): string {
  return new Intl.DateTimeFormat(resolveFormattingLocale(locale || 'en-US'), {
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(date)
}

export function formatGroupDeletionDate(date: Date, locale: string): string {
  return new Intl.DateTimeFormat(resolveFormattingLocale(locale || 'en-US'), {
    dateStyle: 'medium',
  }).format(date)
}

type BalanceRecord = Record<string, { total?: number } | undefined>

type GroupBalancesSnapshot = {
  balances?: BalanceRecord
  suggestedSettlements?: ReadonlyArray<unknown>
  currencyBalances?: ReadonlyArray<{
    balances?: BalanceRecord
    suggestedSettlements?: ReadonlyArray<unknown>
  }>
}

function recordHasNonZeroBalance(record: BalanceRecord | undefined): boolean {
  if (!record) return false
  return Object.values(record).some(
    (balance) => balance != null && (balance.total ?? 0) !== 0,
  )
}

/**
 * Group-wide outstanding-debt state from `groups.balances.list`.
 *
 * - `true`: at least one participant has a non-zero balance (settlement or a
 *   non-default currency bucket).
 * - `false`: balances loaded and every participant nets to zero.
 * - `null`: balances are not available yet (loading or failed) — callers show the
 *   warning because debt status is unknown.
 */
export function hasAnyOutstandingGroupBalance(
  snapshot: GroupBalancesSnapshot | null | undefined,
): boolean | null {
  if (!snapshot) return null
  if (recordHasNonZeroBalance(snapshot.balances)) return true
  if ((snapshot.suggestedSettlements?.length ?? 0) > 0) return true
  for (const bucket of snapshot.currencyBalances ?? []) {
    if (recordHasNonZeroBalance(bucket.balances)) return true
    if ((bucket.suggestedSettlements?.length ?? 0) > 0) return true
  }
  return false
}
