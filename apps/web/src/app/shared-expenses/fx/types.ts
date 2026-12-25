import type { AppRouterOutput } from '@spliit/api/router'
import { getCurrency } from '@spliit/domain'

export type SharedExpenseFxPreviewData =
  AppRouterOutput['sharedExpenses']['previewFx']
export type SharedExpenseFxSnapshot =
  SharedExpenseFxPreviewData['snapshots'][number]
export type SharedExpenseFxLeg = SharedExpenseFxPreviewData['legs'][number]
export type SharedExpenseFxCurrency =
  SharedExpenseFxPreviewData['originalCurrency']

export type SharedExpenseFxObligation = {
  from: string
  to: string
  amount: number
}

export type SharedExpenseFxManualRate = {
  destination: SharedExpenseFxCurrency
  rate: number
}

export type SharedExpenseFxParticipant = {
  id: string
  name: string
  pending?: boolean
  accountId?: string | null
  /** Form group participants carry the account object instead of accountId. */
  account?: { id?: string | null } | null
  pendingFriendGroupId?: string | null
  removed?: boolean
  canAssign?: boolean
}

export function sharedExpenseFxParticipantAccountId(
  participant: SharedExpenseFxParticipant,
): string | null {
  return participant.accountId ?? participant.account?.id ?? null
}

export type SharedExpenseFxPreviewStatus =
  | 'empty'
  | 'invalid'
  | 'offline'
  | 'loading'
  | 'ready'
  | 'error'

export type SharedExpenseFxPreviewState = {
  /** Positive overrides to send to previewFx/create/update. */
  manualRates: SharedExpenseFxManualRate[]
  /** True only when the preview is settled for the current obligations. */
  valid: boolean
  status: SharedExpenseFxPreviewStatus
  preview: SharedExpenseFxPreviewData | null
  error: string | null
}

export type SharedExpenseFxEditBaselineInput = {
  expenseDate: Date | string
  originalCurrencyCode: string
  /** Old obligations in original-currency minor units. */
  obligations: readonly SharedExpenseFxObligation[]
  /** Defaults to the live preview's sharedExpenseId. */
  sharedExpenseId?: string
}

export type SharedExpenseFxOverrideEntry = {
  destination: SharedExpenseFxCurrency
  raw: string
}

export type SharedExpenseFxDestinationGroup = {
  key: string
  destination: SharedExpenseFxCurrency | null
  snapshot: SharedExpenseFxSnapshot | null
  legs: SharedExpenseFxLeg[]
}

export function sharedExpenseCurrencyKey(
  currency: SharedExpenseFxCurrency,
): string {
  const code = currency.currencyCode?.trim()
  return code ? code : `custom:${currency.currency}`
}

export function isSameSharedExpenseCurrency(
  left: SharedExpenseFxCurrency,
  right: SharedExpenseFxCurrency,
): boolean {
  const leftCode = left.currencyCode?.trim()
  const rightCode = right.currencyCode?.trim()
  if (leftCode && rightCode) return leftCode === rightCode
  if (!leftCode && !rightCode) return left.currency === right.currency
  return false
}

export function formatSharedExpenseCurrencyLabel(
  currency: SharedExpenseFxCurrency,
): string {
  return currency.currencyCode ?? currency.currency
}

export function sharedExpenseCurrencyFromCode(
  code: string,
): SharedExpenseFxCurrency {
  const trimmed = code.trim()
  const catalog = getCurrency(trimmed.toUpperCase()) ?? getCurrency(trimmed)
  return {
    currency: catalog?.symbol ?? trimmed,
    currencyCode: catalog?.code ?? trimmed,
  }
}

export function toSharedExpenseFxDateIso(value: Date | string): string | null {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString()
}

export function isValidSharedExpenseFxObligation(
  obligation: SharedExpenseFxObligation,
): boolean {
  return (
    typeof obligation.from === 'string' &&
    obligation.from.length > 0 &&
    typeof obligation.to === 'string' &&
    obligation.to.length > 0 &&
    obligation.from !== obligation.to &&
    Number.isSafeInteger(obligation.amount) &&
    obligation.amount > 0
  )
}

export function isProviderUnavailableFxError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { data?: unknown; shape?: unknown }
  for (const candidate of [record.data, record.shape]) {
    if (!candidate || typeof candidate !== 'object') continue
    if ((candidate as { code?: unknown }).code === 'BAD_GATEWAY') return true
  }
  return false
}

export function buildDestinationGroups(args: {
  legs?: readonly SharedExpenseFxLeg[]
  snapshots?: readonly SharedExpenseFxSnapshot[]
  includeUnreferencedSnapshots?: boolean
}): SharedExpenseFxDestinationGroup[] {
  const snapshots = args.snapshots ?? []
  const snapshotByKey = new Map<string, SharedExpenseFxSnapshot>()
  for (const snapshot of snapshots) {
    snapshotByKey.set(sharedExpenseCurrencyKey(snapshot.to), snapshot)
  }

  const groups: SharedExpenseFxDestinationGroup[] = []
  const groupByKey = new Map<string, SharedExpenseFxDestinationGroup>()

  for (const leg of args.legs ?? []) {
    const key = leg.destination
      ? sharedExpenseCurrencyKey(leg.destination)
      : '__none__'
    let group = groupByKey.get(key)
    if (!group) {
      group = {
        key,
        destination: leg.destination,
        snapshot: leg.destination ? (snapshotByKey.get(key) ?? null) : null,
        legs: [],
      }
      groupByKey.set(key, group)
      groups.push(group)
    }
    group.legs.push(leg)
  }

  if (args.includeUnreferencedSnapshots) {
    for (const snapshot of snapshots) {
      const key = sharedExpenseCurrencyKey(snapshot.to)
      if (groupByKey.has(key)) continue
      const group: SharedExpenseFxDestinationGroup = {
        key,
        destination: snapshot.to,
        snapshot,
        legs: [],
      }
      groupByKey.set(key, group)
      groups.push(group)
    }
  }

  return groups
}

export function groupsFromDestinations(
  destinations: readonly SharedExpenseFxCurrency[],
): SharedExpenseFxDestinationGroup[] {
  return destinations.map((destination) => ({
    key: sharedExpenseCurrencyKey(destination),
    destination,
    snapshot: null,
    legs: [],
  }))
}

export function isPendingAcceptanceLeg(
  leg: SharedExpenseFxLeg,
  participantById: ReadonlyMap<string, SharedExpenseFxParticipant>,
): boolean {
  if (leg.destination !== null) return false
  return (
    participantById.get(leg.from)?.pending === true ||
    participantById.get(leg.to)?.pending === true
  )
}

export function isIdentityOnlySharedExpenseFxPreview(
  preview: SharedExpenseFxPreviewData | null | undefined,
  participants: readonly SharedExpenseFxParticipant[],
): boolean {
  if (!preview || preview.snapshots.length > 0) return false
  const participantById = new Map(
    participants.map((participant) => [participant.id, participant]),
  )
  return !preview.legs.some((leg) =>
    isPendingAcceptanceLeg(leg, participantById),
  )
}

export function filterRemovedSharedExpenseFxObligations(
  obligations: readonly SharedExpenseFxObligation[],
  participants: readonly SharedExpenseFxParticipant[],
): SharedExpenseFxObligation[] {
  const removedIds = new Set(
    participants
      .filter((participant) => participant.removed === true)
      .map((participant) => participant.id),
  )
  if (removedIds.size === 0) {
    return obligations.map(({ from, to, amount }) => ({ from, to, amount }))
  }
  return obligations
    .filter(
      (obligation) =>
        !removedIds.has(obligation.from) && !removedIds.has(obligation.to),
    )
    .map(({ from, to, amount }) => ({ from, to, amount }))
}

export function mergeSharedExpenseFxCurrencies(
  ...groups: ReadonlyArray<
    readonly (SharedExpenseFxCurrency | null | undefined)[] | undefined
  >
): SharedExpenseFxCurrency[] {
  const byKey = new Map<string, SharedExpenseFxCurrency>()
  for (const group of groups) {
    for (const currency of group ?? []) {
      if (!currency) continue
      const key = sharedExpenseCurrencyKey(currency)
      if (!byKey.has(key)) byKey.set(key, currency)
    }
  }
  return [...byKey.values()]
}

export function pendingParticipantNamesForLeg(
  leg: SharedExpenseFxLeg,
  participants: readonly SharedExpenseFxParticipant[],
): string[] {
  const names: string[] = []
  for (const participantId of [leg.from, leg.to]) {
    const participant = participants.find(
      (candidate) => candidate.id === participantId,
    )
    if (participant?.pending && !names.includes(participant.name)) {
      names.push(participant.name)
    }
  }
  return names
}
