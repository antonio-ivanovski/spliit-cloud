import { TRPCError } from '@trpc/server'

import { GroupType, type Prisma } from '@spliit/db'

import {
  exchangeLookupDateForExpenseDate,
  toIsoDate,
} from '../../expense-conversion'
import { balanceExpenseSelect } from '../selects/balance-expense'
import {
  getPendingRequiredPairsForStoredExpense,
  getRequiredPairsForStoredExpense,
  type PendingRequiredPair,
  type TxClient,
} from './access'
import {
  findSharedExpenseFxSnapshot,
  getSharedExpenseObligationsInOriginalCurrency,
  normalizeSharedExpenseCurrency,
  parseSharedExpenseFxSnapshots,
  sameSharedExpenseCurrency,
  sharedExpenseFxSnapshotMatchesExpenseDate,
  tryConvertSharedExpenseObligationAmount,
  type SharedExpenseCurrency,
  type SharedExpenseFxSnapshot,
} from './fx'

const guardSharedExpenseSelect = {
  id: true,
  ledger: { select: { currency: true, currencyCode: true } },
  fxSnapshots: true,
  participants: {
    select: {
      ledgerParticipantId: true,
      accountId: true,
      removedAt: true,
      pendingFriendGroupId: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
  expense: { select: balanceExpenseSelect },
} satisfies Prisma.SharedExpenseSelect

type GuardSharedExpenseRow = Prisma.SharedExpenseGetPayload<{
  select: typeof guardSharedExpenseSelect
}>

type GuardDestination = {
  destination: SharedExpenseCurrency
  label: string
  snapshot: SharedExpenseFxSnapshot | null
}

function retryableConflict(message: string): TRPCError {
  return new TRPCError({
    code: 'CONFLICT',
    message: `${message} Retry the operation.`,
  })
}

function currencyLabel(currency: SharedExpenseCurrency): string {
  return currency.currencyCode ?? currency.currency
}

function resolveLiveDestination(args: {
  destination: SharedExpenseCurrency
  originalCurrency: SharedExpenseCurrency
  expenseDate: Date | string
  todayIso?: string
  expectedLookupDate: string
  snapshots: readonly SharedExpenseFxSnapshot[]
  label: string
}): GuardDestination {
  const destination = normalizeSharedExpenseCurrency(args.destination)
  const label = `${args.label} (${currencyLabel(destination)})`
  if (sameSharedExpenseCurrency(args.originalCurrency, destination)) {
    return { destination, label, snapshot: null }
  }
  const snapshot = findSharedExpenseFxSnapshot(args.snapshots, destination)
  if (
    !snapshot ||
    !sameSharedExpenseCurrency(snapshot.from, args.originalCurrency)
  ) {
    throw retryableConflict(
      `Shared expense FX snapshot for ${label} is missing or does not match ${currencyLabel(args.originalCurrency)} -> ${currencyLabel(destination)}; the FX plan is stale.`,
    )
  }
  if (
    !sharedExpenseFxSnapshotMatchesExpenseDate({
      snapshot,
      expenseDate: args.expenseDate,
      todayIso: args.todayIso,
    })
  ) {
    throw retryableConflict(
      `Shared expense FX snapshot for ${label} has lookup date ${snapshot.lookupDate}${snapshot.expenseDate ? ` for expense date ${snapshot.expenseDate}` : ''}, expected lookup ${args.expectedLookupDate} for expense date ${toIsoDate(args.expenseDate)}; the FX plan is stale.`,
    )
  }
  return { destination, label, snapshot }
}

function assertLegConverts(args: {
  leg: { from: string; to: string; amount: number }
  requirement: GuardDestination
  originalCurrency: SharedExpenseCurrency
}): void {
  const converted = tryConvertSharedExpenseObligationAmount({
    amount: args.leg.amount,
    from: args.originalCurrency,
    to: args.requirement.destination,
    snapshot: args.requirement.snapshot,
  })
  if (converted == null || converted === 0) {
    throw retryableConflict(
      `Shared expense FX conversion to ${args.requirement.label} cannot represent obligation ${args.leg.from} -> ${args.leg.to} (${args.leg.amount} minor units) safely without dropping it.`,
    )
  }
}

function isInviterPendingLeg(
  leg: { from: string; to: string },
  pair: PendingRequiredPair,
): boolean {
  return (
    (leg.from === pair.inviterSharedParticipantId &&
      leg.to === pair.pendingSharedParticipantId) ||
    (leg.from === pair.pendingSharedParticipantId &&
      leg.to === pair.inviterSharedParticipantId)
  )
}

/**
 * Post-reconciliation, in-transaction FX integrity guard for a shared-expense
 * write. Re-reads the freshly persisted expense and participants through `tx`
 * (never trusting the pre-lock preparation), re-derives every live destination
 * currency and inviter-to-pending requirement, and verifies:
 *
 * - Every non-identity live destination has exactly one frozen snapshot from the
 *   current original currency with the expected lookup date;
 * - Every required friend pair rejects if its pair ledger is missing;
 * - Every projected obligation converts to a non-zero safe integer, so the
 *   read-side lenient projection (`balances.ts`) can never silently skip debt.
 *
 * Historical snapshots for retired destinations are left alone (swaps retain
 * them for history). This function only reads existing rows and snapshots; it
 * never calls FX providers, so it is safe inside a transaction. Call it after
 * `reconcileSharedExpensePairLedgers`/`reconcileRequiredPairLedgers` and
 * snapshot persistence, immediately before returning from the transaction.
 */
export async function assertSharedExpenseFxWriteConsistent(args: {
  tx: TxClient
  sharedExpenseId: string
  todayIso?: string
}): Promise<void> {
  const shared = (await args.tx.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: guardSharedExpenseSelect,
  })) as GuardSharedExpenseRow | null
  if (!shared) {
    throw retryableConflict(
      'Shared expense disappeared before FX validation; the write is stale.',
    )
  }
  const expense = shared.expense
  if (!expense) return

  const sharedLedger = normalizeSharedExpenseCurrency(shared.ledger)
  const { originalCurrency, obligations } =
    getSharedExpenseObligationsInOriginalCurrency(expense, sharedLedger)
  const liveObligations = obligations.filter((leg) => leg.amount !== 0)

  const requiredPairs = getRequiredPairsForStoredExpense({
    id: shared.id,
    expense,
    participants: shared.participants,
  })
  const pendingPairs = await getPendingRequiredPairsForStoredExpense({
    client: args.tx,
    expense,
    participants: shared.participants,
  })

  const pairKeys = [...new Set(requiredPairs.map((pair) => pair.key))]
  const pairCurrencyByKey = new Map<string, SharedExpenseCurrency>()
  if (pairKeys.length > 0) {
    const groups = await args.tx.group.findMany({
      where: {
        groupType: GroupType.FRIEND,
        friendPairKey: { in: pairKeys },
      },
      select: {
        friendPairKey: true,
        ledger: { select: { currency: true, currencyCode: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    for (const group of groups) {
      if (!group.friendPairKey || pairCurrencyByKey.has(group.friendPairKey)) {
        continue
      }
      pairCurrencyByKey.set(
        group.friendPairKey,
        normalizeSharedExpenseCurrency(group.ledger),
      )
    }
    for (const key of pairKeys) {
      if (!pairCurrencyByKey.has(key)) {
        throw retryableConflict(
          `Shared expense FX validation could not find the required friend ledger for pair ${key}; participants or reconciliation are stale.`,
        )
      }
    }
  }

  const snapshots = parseSharedExpenseFxSnapshots(shared.fxSnapshots)
  const expectedLookupDate = exchangeLookupDateForExpenseDate(
    toIsoDate(expense.expenseDate),
    args.todayIso,
  )
  const destinationFor = (
    destination: SharedExpenseCurrency,
    label: string,
  ): GuardDestination =>
    resolveLiveDestination({
      destination,
      originalCurrency,
      expenseDate: expense.expenseDate,
      todayIso: args.todayIso,
      expectedLookupDate,
      snapshots,
      label,
    })

  const sharedRequirement = destinationFor(sharedLedger, 'shared ledger')

  const pairRequirementByKey = new Map<string, GuardDestination>()
  for (const pair of requiredPairs) {
    const currency = pairCurrencyByKey.get(pair.key)
    if (!currency) continue
    pairRequirementByKey.set(
      pair.key,
      destinationFor(currency, `friend ledger ${pair.key}`),
    )
  }

  const pendingRequirementByGroup = new Map<string, GuardDestination>()
  for (const pair of pendingPairs) {
    if (pendingRequirementByGroup.has(pair.pendingFriendGroupId)) continue
    pendingRequirementByGroup.set(
      pair.pendingFriendGroupId,
      destinationFor(
        pair.pendingGroup.ledger,
        `pending friend ledger ${pair.pendingFriendGroupId}`,
      ),
    )
  }

  for (const pair of pendingPairs) {
    const requirement = pendingRequirementByGroup.get(
      pair.pendingFriendGroupId,
    )!
    for (const leg of liveObligations) {
      if (!isInviterPendingLeg(leg, pair)) continue
      assertLegConverts({ leg, requirement, originalCurrency })
    }
  }

  const activeAccountByParticipant = new Map<string, string>()
  for (const participant of shared.participants) {
    if (participant.removedAt != null || participant.accountId == null) continue
    if ((participant.pendingFriendGroupId ?? null) != null) continue
    activeAccountByParticipant.set(
      participant.ledgerParticipantId,
      participant.accountId,
    )
  }

  for (const leg of liveObligations) {
    const fromAccount = activeAccountByParticipant.get(leg.from)
    const toAccount = activeAccountByParticipant.get(leg.to)
    if (fromAccount && toAccount && fromAccount !== toAccount) {
      const key =
        fromAccount < toAccount
          ? `${fromAccount}:${toAccount}`
          : `${toAccount}:${fromAccount}`
      const requirement = pairRequirementByKey.get(key)
      if (!requirement) {
        throw retryableConflict(
          `Shared expense FX validation found an unplanned live friend-ledger pair ${key}; participants are stale.`,
        )
      }
      assertLegConverts({ leg, requirement, originalCurrency })
    }
    // Missing pair ledgers and future acceptance materialize in the shared
    // ledger currency, so every leg must project safely there as well.
    assertLegConverts({
      leg,
      requirement: sharedRequirement,
      originalCurrency,
    })
  }
}
