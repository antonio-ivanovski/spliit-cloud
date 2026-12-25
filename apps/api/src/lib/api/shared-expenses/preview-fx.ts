import { TRPCError } from '@trpc/server'

import { GroupType, prisma } from '@spliit/db'

import {
  friendPairKey,
  loadPendingFriendLedgerForGroup,
  requireActiveSharedExpenseAccess,
  type PendingFriendLedgerPair,
  type SharedExpenseClient,
} from './access'
import {
  convertSharedExpenseObligationAmount,
  normalizeSharedExpenseCurrency,
  resolveSharedExpenseFxSnapshots,
  sameSharedExpenseCurrency,
  sharedExpenseCurrencyFromCode,
  sharedExpenseCurrencyKey,
  type SharedExpenseCurrency,
  type SharedExpenseFxManualRate,
  type SharedExpenseFxServiceOptions,
  type SharedExpenseFxSnapshot,
} from './fx'

export type SharedExpenseFxPreviewObligation = {
  /** Shared-expense ledger participant id (debtor). */
  from: string
  /** Shared-expense ledger participant id (creditor). */
  to: string
  /** Amount in the original currency's minor units. */
  amount: number
}

export type SharedExpenseFxPreviewManualRateEntry =
  | {
      currencyCode: string
      currency?: string
      rate: number
    }
  | {
      destination: {
        currency: string
        currencyCode?: string | null
      }
      rate: number
    }

export type SharedExpenseFxPreviewManualRates =
  | Readonly<Record<string, number>>
  | readonly SharedExpenseFxPreviewManualRateEntry[]

export type SharedExpenseFxPreviewLeg = {
  from: string
  to: string
  amount: number
  /**
   * Amount converted into the destination pair ledger's currency, or `amount`
   * unchanged when `destination` is null (no pair ledger projects this leg).
   */
  convertedAmount: number
  /** Pair-ledger currency, or null when no ledger currently projects the leg. */
  destination: SharedExpenseCurrency | null
  /** Frozen snapshot used for conversion; null for identity/no destination. */
  snapshot: SharedExpenseFxSnapshot | null
}

export type SharedExpenseFxPreviewResult = {
  lookupDate: string
  originalCurrency: SharedExpenseCurrency
  legs: SharedExpenseFxPreviewLeg[]
  /** Distinct snapshots referenced by `legs` (no unrelated pair data). */
  snapshots: SharedExpenseFxSnapshot[]
}

export type SharedExpenseFxPreviewArgs = {
  sharedExpenseId: string
  accountId: string
  expenseDate: Date | string
  /**
   * Full original-currency identity, preserving a null `currencyCode` for
   * custom currencies. Takes precedence over `originalCurrencyCode`.
   */
  originalCurrency?: SharedExpenseCurrency
  originalCurrencyCode?: string
  obligations: readonly SharedExpenseFxPreviewObligation[]
  manualRates?: SharedExpenseFxPreviewManualRates
  todayIso?: string
  fx?: SharedExpenseFxServiceOptions
  client?: SharedExpenseClient
}

type PreviewSharedParticipant = {
  ledgerParticipantId: string
  accountId: string | null
  removedAt: Date | null
  pendingFriendGroupId?: string | null
}

type ManualRateMatcher = {
  recordKey?: string
  currencyCode?: string
  currency?: string
  destination?: SharedExpenseCurrency
  rate: number
}

function normalizeManualRates(
  input: SharedExpenseFxPreviewManualRates | undefined,
): ManualRateMatcher[] {
  if (!input) return []
  const entries: Array<{
    recordKey?: string
    currencyCode?: string
    currency?: string
    destination?: SharedExpenseCurrency
    rate: number
  }> = []
  if (Array.isArray(input)) {
    for (const entry of input as readonly SharedExpenseFxPreviewManualRateEntry[]) {
      if ('destination' in entry) {
        entries.push({
          destination: normalizeSharedExpenseCurrency(entry.destination),
          rate: entry.rate,
        })
      } else {
        entries.push({
          currencyCode: entry.currencyCode,
          currency: entry.currency,
          rate: entry.rate,
        })
      }
    }
  } else {
    for (const [recordKey, rate] of Object.entries(
      input as Readonly<Record<string, number>>,
    )) {
      entries.push({ recordKey, rate })
    }
  }
  for (const entry of entries) {
    if (!Number.isFinite(entry.rate) || entry.rate <= 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Manual rates must be positive finite numbers',
      })
    }
  }
  return entries
}

function manualRateForDestination(
  matchers: readonly ManualRateMatcher[],
  destination: SharedExpenseCurrency,
): number | undefined {
  let matched: number | undefined
  const destinationKey = sharedExpenseCurrencyKey(destination)
  const destinationCode = destination.currencyCode?.toUpperCase() ?? null
  for (const matcher of matchers) {
    let matches = false
    if (matcher.recordKey != null) {
      const key = matcher.recordKey.trim()
      matches =
        key === destinationKey ||
        key === destination.currency ||
        (destinationCode != null && key.toUpperCase() === destinationCode)
    } else if (matcher.destination) {
      matches = sameSharedExpenseCurrency(matcher.destination, destination)
    } else if (matcher.currencyCode != null) {
      matches =
        matcher.currencyCode.trim().toUpperCase() === destinationCode ||
        (destinationCode == null &&
          matcher.currencyCode.trim() === destination.currency)
    } else if (matcher.currency != null) {
      matches =
        matcher.currency === destination.currency &&
        destination.currencyCode == null
    }
    if (matches) matched = matcher.rate
  }
  return matched
}

function validateObligations(
  obligations: readonly SharedExpenseFxPreviewObligation[],
  participantById: Map<string, PreviewSharedParticipant>,
): void {
  for (const leg of obligations) {
    if (!Number.isSafeInteger(leg.amount) || leg.amount <= 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Obligations must use positive integer minor-unit amounts',
      })
    }
    if (leg.from === leg.to) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Obligation participants must differ',
      })
    }
    for (const participantId of [leg.from, leg.to]) {
      const participant = participantById.get(participantId)
      if (!participant || participant.removedAt != null) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'Obligation participant is not an active participant of this shared expense',
        })
      }
    }
  }
}

type ParticipantSide =
  | { kind: 'active'; accountId: string }
  | { kind: 'pending'; pendingFriendGroupId: string; accountId: string | null }
  | { kind: 'none' }

function participantSide(
  participant: PreviewSharedParticipant,
): ParticipantSide {
  const pendingFriendGroupId = participant.pendingFriendGroupId ?? null
  if (pendingFriendGroupId != null) {
    return {
      kind: 'pending',
      pendingFriendGroupId,
      accountId: participant.accountId,
    }
  }
  if (participant.accountId != null) {
    return { kind: 'active', accountId: participant.accountId }
  }
  return { kind: 'none' }
}

/**
 * Authorized preview of converted shared-expense obligations. Verifies the
 * caller's active shared-expense access and that every obligation references an
 * active participant of that shared expense, resolves only the destination pair
 * ledgers referenced by those obligations (never unrelated pairs), and returns
 * the same frozen snapshot resolution a save would use.
 */
export async function previewSharedExpenseFxForAccount(
  args: SharedExpenseFxPreviewArgs,
): Promise<SharedExpenseFxPreviewResult> {
  const client = args.client ?? prisma
  await requireActiveSharedExpenseAccess({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
    client,
  })
  const sharedExpense = await client.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: {
      id: true,
      ledger: { select: { currency: true, currencyCode: true } },
      fxSnapshots: true,
      expense: { select: { expenseDate: true } },
      participants: {
        select: {
          ledgerParticipantId: true,
          accountId: true,
          removedAt: true,
          pendingFriendGroupId: true,
        },
      },
    },
  })
  if (!sharedExpense) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense not found',
    })
  }

  const participantById = new Map<string, PreviewSharedParticipant>(
    sharedExpense.participants.map((participant) => [
      participant.ledgerParticipantId,
      participant,
    ]),
  )
  validateObligations(args.obligations, participantById)
  let originalCurrency: SharedExpenseCurrency
  if (args.originalCurrency) {
    originalCurrency = normalizeSharedExpenseCurrency(args.originalCurrency)
  } else if (args.originalCurrencyCode) {
    originalCurrency = sharedExpenseCurrencyFromCode(args.originalCurrencyCode)
  } else {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'originalCurrency or originalCurrencyCode is required',
    })
  }
  const sharedLedgerCurrency = normalizeSharedExpenseCurrency(
    sharedExpense.ledger,
  )

  const activePairKeys = new Set<string>()
  const pendingGroupIds = new Set<string>()
  for (const leg of args.obligations) {
    const fromSide = participantSide(participantById.get(leg.from)!)
    const toSide = participantSide(participantById.get(leg.to)!)
    if (fromSide.kind === 'active' && toSide.kind === 'active') {
      if (fromSide.accountId !== toSide.accountId) {
        activePairKeys.add(friendPairKey(fromSide.accountId, toSide.accountId))
      }
    } else if (fromSide.kind === 'pending' && toSide.kind === 'active') {
      pendingGroupIds.add(fromSide.pendingFriendGroupId)
    } else if (fromSide.kind === 'active' && toSide.kind === 'pending') {
      pendingGroupIds.add(toSide.pendingFriendGroupId)
    }
  }

  const pairCurrencyByKey = new Map<string, SharedExpenseCurrency>()
  if (activePairKeys.size > 0) {
    const groups =
      (await client.group.findMany({
        where: {
          groupType: GroupType.FRIEND,
          friendPairKey: { in: [...activePairKeys] },
        },
        select: {
          friendPairKey: true,
          ledger: { select: { currency: true, currencyCode: true } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })) ?? []
    for (const group of groups) {
      if (!group.friendPairKey || pairCurrencyByKey.has(group.friendPairKey)) {
        continue
      }
      pairCurrencyByKey.set(
        group.friendPairKey,
        normalizeSharedExpenseCurrency(group.ledger),
      )
    }
  }

  const pendingGroupById = new Map<string, PendingFriendLedgerPair | null>()
  for (const pendingGroupId of pendingGroupIds) {
    if (pendingGroupById.has(pendingGroupId)) continue
    pendingGroupById.set(
      pendingGroupId,
      await loadPendingFriendLedgerForGroup(client, pendingGroupId),
    )
  }

  const destinationByLegIndex: Array<SharedExpenseCurrency | null> = []
  const uniqueDestinations: SharedExpenseCurrency[] = []
  const seenDestinationKeys = new Set<string>()
  const addDestination = (
    destination: SharedExpenseCurrency,
  ): SharedExpenseCurrency => {
    const normalized = normalizeSharedExpenseCurrency(destination)
    const key = sharedExpenseCurrencyKey(normalized)
    if (!seenDestinationKeys.has(key)) {
      seenDestinationKeys.add(key)
      uniqueDestinations.push(normalized)
    }
    return normalized
  }

  for (const leg of args.obligations) {
    const fromSide = participantSide(participantById.get(leg.from)!)
    const toSide = participantSide(participantById.get(leg.to)!)
    let destination: SharedExpenseCurrency | null = null
    if (fromSide.kind === 'active' && toSide.kind === 'active') {
      if (fromSide.accountId !== toSide.accountId) {
        destination = addDestination(
          pairCurrencyByKey.get(
            friendPairKey(fromSide.accountId, toSide.accountId),
          ) ?? sharedLedgerCurrency,
        )
      }
    } else if (fromSide.kind === 'pending' && toSide.kind === 'active') {
      const pendingGroup = pendingGroupById.get(fromSide.pendingFriendGroupId)
      if (pendingGroup?.inviterAccountId === toSide.accountId) {
        destination = addDestination(pendingGroup.ledger)
      }
    } else if (fromSide.kind === 'active' && toSide.kind === 'pending') {
      const pendingGroup = pendingGroupById.get(toSide.pendingFriendGroupId)
      if (pendingGroup?.inviterAccountId === fromSide.accountId) {
        destination = addDestination(pendingGroup.ledger)
      }
    }
    destinationByLegIndex.push(destination)
  }

  const manualMatchers = normalizeManualRates(args.manualRates)
  const manualRates: SharedExpenseFxManualRate[] = []
  for (const destination of uniqueDestinations) {
    const rate = manualRateForDestination(manualMatchers, destination)
    if (rate !== undefined) {
      manualRates.push({ destination, rate })
    }
  }
  const resolved = await resolveSharedExpenseFxSnapshots({
    expenseDate: args.expenseDate,
    previousExpenseDate: sharedExpense.expense?.expenseDate,
    originalCurrency,
    destinations: uniqueDestinations,
    existingSnapshots: sharedExpense.fxSnapshots,
    manualRates,
    todayIso: args.todayIso,
    fx: args.fx,
  })
  // The requested expense date is an internal freeze marker; keep the public
  // preview snapshot shape stable.
  const publicSnapshots = resolved.snapshots.map((snapshot) => {
    const copy = { ...snapshot }
    delete copy.expenseDate
    return copy
  })
  const snapshotByDestinationKey = new Map(
    publicSnapshots.map((snapshot) => [
      sharedExpenseCurrencyKey(snapshot.to),
      snapshot,
    ]),
  )

  const legs: SharedExpenseFxPreviewLeg[] = args.obligations.map(
    (leg, index) => {
      const destination = destinationByLegIndex[index] ?? null
      if (!destination) {
        return {
          from: leg.from,
          to: leg.to,
          amount: leg.amount,
          convertedAmount: leg.amount,
          destination: null,
          snapshot: null,
        }
      }
      const snapshot =
        snapshotByDestinationKey.get(sharedExpenseCurrencyKey(destination)) ??
        null
      return {
        from: leg.from,
        to: leg.to,
        amount: leg.amount,
        convertedAmount: convertSharedExpenseObligationAmount({
          amount: leg.amount,
          from: originalCurrency,
          to: destination,
          snapshot,
        }),
        destination,
        snapshot,
      }
    },
  )

  // Only return snapshots actually referenced by the returned legs.
  const referencedSnapshotKeys = new Set<string>()
  for (const leg of legs) {
    if (leg.snapshot) {
      referencedSnapshotKeys.add(sharedExpenseCurrencyKey(leg.snapshot.to))
    }
  }
  const snapshots = publicSnapshots.filter((snapshot) =>
    referencedSnapshotKeys.has(sharedExpenseCurrencyKey(snapshot.to)),
  )

  return {
    lookupDate: resolved.lookupDate,
    originalCurrency,
    legs,
    snapshots,
  }
}
