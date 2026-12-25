import { TRPCError } from '@trpc/server'

import { GroupMemberStatus, GroupType, prisma, type Prisma } from '@spliit/db'
import { getExpenseObligations } from '@spliit/domain'

import { getGroupBalances } from '../balances'
import {
  balanceExpenseSelect,
  toBalanceExpense,
} from '../selects/balance-expense'
import {
  friendPairKey,
  loadPendingFriendLedgerForGroup,
  requireActiveSharedExpenseAccess,
  sharedExpenseParticipantSelect,
  sharedParticipantDisplay,
  type PendingFriendLedgerPair,
  type SharedExpenseClient,
  type SharedExpenseParticipantRow,
} from './access'
import {
  findSharedExpenseFxSnapshot,
  getSharedExpenseObligationsInOriginalCurrency,
  normalizeSharedExpenseCurrency,
  parseSharedExpenseFxSnapshots,
  tryConvertSharedExpenseObligationAmount,
  type SharedExpenseCurrency,
} from './fx'
import {
  loadPendingPublicDisplays,
  resolvePendingPublicName,
  type PendingPublicDisplayByGroupId,
} from './pending-public-display'

export type SharedExpenseSettlementObligationAmounts = {
  /** What the caller owes the peer from this shared expense (paid/outgoing). */
  youOwe: number
  /** What the peer owes the caller from this shared expense (received/incoming). */
  peerOwesYou: number
}

export type SharedExpenseSettlementProjectionIssue =
  | 'MISSING_FX_SNAPSHOT'
  | 'PAIR_LEDGER_PROJECTION_UNAVAILABLE'

export type SharedExpenseSettlementFriendLedger = {
  /** FRIEND ledger group id for this caller-peer pair. */
  groupId: string
  /** True while the peer has not accepted the friend invitation yet. */
  pending: boolean
  /** Pair ledger currency in which `net` is denominated. */
  currency: string
  currencyCode: string | null
  /**
   * Caller's current net across the whole pair ledger (all shared expenses and
   * native ledger expenses/settlements), in pair ledger currency. Positive
   * means the peer owes the caller; negative means the caller owes the peer.
   */
  net: number
  /**
   * Whether every nonzero caller-peer leg of this shared expense could be
   * projected into the pair ledger currency with frozen FX snapshots.
   */
  projectionComplete: boolean
  /** Reason the pair ledger net may omit this shared expense, when any. */
  projectionIssue: SharedExpenseSettlementProjectionIssue | null
  /**
   * True only when `net` is zero and this shared expense is represented in the
   * pair ledger. Null when the settled state cannot be confirmed (for example,
   * a missing frozen FX snapshot). This reflects the whole friend ledger, never
   * this individual shared expense.
   */
  settled: boolean | null
}

export type SharedExpenseSettlementPair = {
  /** Peer shared-expense ledger participant id. */
  participantId: string
  /** Peer account id; null while the peer is a pending invitee. */
  accountId: string | null
  name: string
  image: string | null
  pending: boolean
  /** Caller's obligations in this shared expense for this pair, both sides. */
  obligations: SharedExpenseSettlementObligationAmounts
  /** Current caller-peer friend ledger snapshot, or null when unavailable. */
  friendLedger: SharedExpenseSettlementFriendLedger | null
}

export type SharedExpenseSettlementAwarenessResult = {
  sharedExpenseId: string
  /** Shared-expense ledger display currency for `obligations` amounts. */
  currency: string
  currencyCode: string | null
  /** Only pairs involving the caller; third-party ledger data is never returned. */
  pairs: SharedExpenseSettlementPair[]
}

export type GetSharedExpenseSettlementAwarenessArgs = {
  sharedExpenseId: string
  accountId: string
  client?: SharedExpenseClient
}

type EligiblePeer = {
  pending: boolean
}

type PairAccumulator = {
  peer: SharedExpenseParticipantRow
  eligibility: EligiblePeer
  obligations: SharedExpenseSettlementObligationAmounts
}

type ResolvedPairLedger = {
  groupId: string
  pending: boolean
  currency: SharedExpenseCurrency
  callerLedgerParticipantId: string
}

const settlementSharedExpenseSelect = {
  id: true,
  expenseId: true,
  fxSnapshots: true,
  ledger: { select: { currency: true, currencyCode: true } },
  participants: {
    select: sharedExpenseParticipantSelect,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
  expense: { select: balanceExpenseSelect },
} satisfies Prisma.SharedExpenseSelect

const activePairGroupSelect = {
  id: true,
  friendPairKey: true,
  ledger: { select: { currency: true, currencyCode: true } },
  members: {
    where: { status: GroupMemberStatus.ACTIVE },
    select: {
      accountId: true,
      ledgerParticipant: { select: { id: true } },
    },
  },
} satisfies Prisma.GroupSelect

type ActivePairGroupRow = Prisma.GroupGetPayload<{
  select: typeof activePairGroupSelect
}>

function eligiblePeer(
  participant: SharedExpenseParticipantRow,
): EligiblePeer | null {
  if (participant.removedAt != null) return null
  const pendingGroupId = participant.pendingFriendGroupId ?? null
  if (pendingGroupId != null) {
    // Pending invitees have no account yet; an accepted participant is relinked
    // to its account and clears the pending group pointer.
    if (participant.accountId != null) return null
    return { pending: true }
  }
  if (participant.accountId != null) return { pending: false }
  // Deleted/unlinked participants without a pending invitation are not
  // settleable and must never surface ledger data.
  return null
}

function participantName(
  participant: SharedExpenseParticipantRow,
  pending: boolean,
  pendingDisplayByGroupId: PendingPublicDisplayByGroupId,
): string {
  if (pending) {
    return resolvePendingPublicName(
      pendingDisplayByGroupId,
      participant.pendingFriendGroupId,
      participant.ledgerParticipant.displayName,
      participant.account?.name,
    )
  }
  return sharedParticipantDisplay(participant).name
}

function resolvePairLedger(args: {
  callerAccountId: string
  peer: SharedExpenseParticipantRow
  eligibility: EligiblePeer
  activeGroupsByKey: ReadonlyMap<string, ActivePairGroupRow>
  pendingById: ReadonlyMap<string, PendingFriendLedgerPair | null>
}): ResolvedPairLedger | null {
  const { callerAccountId, peer, eligibility } = args
  if (eligibility.pending) {
    const pendingGroupId = peer.pendingFriendGroupId ?? null
    if (!pendingGroupId) return null
    const pending = args.pendingById.get(pendingGroupId)
    // Only the inviter's own pending ledger can be used. A pending friend of
    // another participant must not expose that participant's ledger.
    if (!pending || pending.inviterAccountId !== callerAccountId) return null
    return {
      groupId: pending.groupId,
      pending: true,
      currency: pending.ledger,
      callerLedgerParticipantId: pending.inviterLedgerParticipantId,
    }
  }

  const peerAccountId = peer.accountId
  if (!peerAccountId || peerAccountId === callerAccountId) return null
  const key = friendPairKey(callerAccountId, peerAccountId)
  const group = args.activeGroupsByKey.get(key)
  if (!group || group.friendPairKey !== key) return null
  // A FRIEND ledger is a two-account pair ledger. If either active account
  // member is missing (for example after deletion or leave), its balance is not
  // a caller-peer pair net and must not be shown.
  if (group.members.length !== 2) return null
  const callerMember = group.members.find(
    (member) => member.accountId === callerAccountId,
  )
  const peerMember = group.members.find(
    (member) => member.accountId === peerAccountId,
  )
  const callerLedgerParticipantId = callerMember?.ledgerParticipant?.id
  const peerLedgerParticipantId = peerMember?.ledgerParticipant?.id
  if (!callerLedgerParticipantId || !peerLedgerParticipantId) return null

  return {
    groupId: group.id,
    pending: false,
    currency: normalizeSharedExpenseCurrency(group.ledger),
    callerLedgerParticipantId,
  }
}

function projectionIssueForPair(args: {
  originalLegAmounts: readonly number[]
  originalCurrency: SharedExpenseCurrency
  pairCurrency: SharedExpenseCurrency
  snapshots: ReturnType<typeof parseSharedExpenseFxSnapshots>
}): SharedExpenseSettlementProjectionIssue | null {
  if (args.originalLegAmounts.length === 0) {
    return 'PAIR_LEDGER_PROJECTION_UNAVAILABLE'
  }
  const snapshot = findSharedExpenseFxSnapshot(
    args.snapshots,
    args.pairCurrency,
  )
  for (const amount of args.originalLegAmounts) {
    const converted = tryConvertSharedExpenseObligationAmount({
      amount,
      from: args.originalCurrency,
      to: args.pairCurrency,
      snapshot,
    })
    if (converted == null) return 'MISSING_FX_SNAPSHOT'
  }
  return null
}

/**
 * Authorized, account-only settlement awareness for one shared expense.
 *
 * Returns only the caller's own pair obligations (both outgoing and incoming)
 * and, for each such pair, the caller's current net in the corresponding
 * whole-friend ledger. Pair balances are read from each pair's own FRIEND
 * ledger only after validating that the ledger belongs to the caller and the
 * peer; third-party ledger balances are never loaded or returned. Pending
 * invitee pairs use only the caller's pending friend ledger, mixed-currency
 * pairs report an unknown settled state when frozen FX projection is missing,
 * and removed/deleted participants are excluded.
 */
export async function getSharedExpenseSettlementAwareness(
  args: GetSharedExpenseSettlementAwarenessArgs,
): Promise<SharedExpenseSettlementAwarenessResult> {
  const client = args.client ?? prisma
  await requireActiveSharedExpenseAccess({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
    client,
  })

  const sharedExpense = await client.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: settlementSharedExpenseSelect,
  })
  if (!sharedExpense) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense not found',
    })
  }
  const sharedLedger = normalizeSharedExpenseCurrency(sharedExpense.ledger)
  const emptyResult: SharedExpenseSettlementAwarenessResult = {
    sharedExpenseId: sharedExpense.id,
    currency: sharedLedger.currency,
    currencyCode: sharedLedger.currencyCode,
    pairs: [],
  }

  const callerParticipant = sharedExpense.participants.find(
    (participant) =>
      participant.accountId === args.accountId &&
      participant.removedAt === null,
  )
  if (!callerParticipant) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense not found',
    })
  }
  const expense = sharedExpense.expense
  if (!sharedExpense.expenseId || !expense) return emptyResult

  const callerParticipantId = callerParticipant.ledgerParticipantId
  const participantById = new Map(
    sharedExpense.participants.map((participant) => [
      participant.ledgerParticipantId,
      participant,
    ]),
  )

  // Obligations in the shared-expense display currency match the detail debt
  // rows; original-currency legs drive the per-pair ledger projection check.
  const displayObligations = getExpenseObligations(toBalanceExpense(expense))
  const { originalCurrency, obligations: originalObligations } =
    getSharedExpenseObligationsInOriginalCurrency(expense, sharedLedger)
  const snapshots = parseSharedExpenseFxSnapshots(sharedExpense.fxSnapshots)

  const accumulators = new Map<string, PairAccumulator>()
  for (const leg of displayObligations) {
    if (leg.amount === 0) continue
    let peerId: string | null = null
    let side: keyof SharedExpenseSettlementObligationAmounts | null = null
    if (leg.from === callerParticipantId) {
      peerId = leg.to
      side = 'youOwe'
    } else if (leg.to === callerParticipantId) {
      peerId = leg.from
      side = 'peerOwesYou'
    }
    if (!peerId || !side || peerId === callerParticipantId) continue
    const peer = participantById.get(peerId)
    if (!peer) continue
    const eligibility = eligiblePeer(peer)
    if (!eligibility) continue
    let accumulator = accumulators.get(peerId)
    if (!accumulator) {
      accumulator = {
        peer,
        eligibility,
        obligations: { youOwe: 0, peerOwesYou: 0 },
      }
      accumulators.set(peerId, accumulator)
    }
    accumulator.obligations[side] += leg.amount
  }
  if (accumulators.size === 0) return emptyResult

  const originalLegAmountsByPeer = new Map<string, number[]>()
  for (const leg of originalObligations) {
    if (leg.amount === 0) continue
    let peerId: string | null = null
    if (leg.from === callerParticipantId) peerId = leg.to
    else if (leg.to === callerParticipantId) peerId = leg.from
    if (!peerId || !accumulators.has(peerId)) continue
    const amounts = originalLegAmountsByPeer.get(peerId)
    if (amounts) amounts.push(leg.amount)
    else originalLegAmountsByPeer.set(peerId, [leg.amount])
  }

  const participantOrder = new Map(
    sharedExpense.participants.map((participant, index) => [
      participant.ledgerParticipantId,
      index,
    ]),
  )
  const orderedAccumulators = [...accumulators.entries()].sort(
    ([leftId], [rightId]) =>
      (participantOrder.get(leftId) ?? 0) -
        (participantOrder.get(rightId) ?? 0) || leftId.localeCompare(rightId),
  )

  const activePairKeys = new Set<string>()
  const pendingGroupIds = new Set<string>()
  for (const [, accumulator] of orderedAccumulators) {
    if (accumulator.eligibility.pending) {
      if (accumulator.peer.pendingFriendGroupId) {
        pendingGroupIds.add(accumulator.peer.pendingFriendGroupId)
      }
    } else if (
      accumulator.peer.accountId &&
      accumulator.peer.accountId !== args.accountId
    ) {
      activePairKeys.add(
        friendPairKey(args.accountId, accumulator.peer.accountId),
      )
    }
  }

  const activeGroupsByKey = new Map<string, ActivePairGroupRow>()
  if (activePairKeys.size > 0) {
    const groups = await client.group.findMany({
      where: {
        groupType: GroupType.FRIEND,
        friendPairKey: { in: [...activePairKeys] },
      },
      select: activePairGroupSelect,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    for (const group of groups) {
      if (group.friendPairKey && !activeGroupsByKey.has(group.friendPairKey)) {
        activeGroupsByKey.set(group.friendPairKey, group)
      }
    }
  }

  const pendingById = new Map<string, PendingFriendLedgerPair | null>()
  for (const pendingGroupId of pendingGroupIds) {
    if (pendingById.has(pendingGroupId)) continue
    pendingById.set(
      pendingGroupId,
      await loadPendingFriendLedgerForGroup(client, pendingGroupId),
    )
  }
  const pendingDisplayByGroupId = await loadPendingPublicDisplays(
    client,
    pendingGroupIds,
  )

  const pairs: SharedExpenseSettlementPair[] = []
  for (const [peerId, accumulator] of orderedAccumulators) {
    const resolved = resolvePairLedger({
      callerAccountId: args.accountId,
      peer: accumulator.peer,
      eligibility: accumulator.eligibility,
      activeGroupsByKey,
      pendingById,
    })

    let friendLedger: SharedExpenseSettlementFriendLedger | null = null
    if (resolved) {
      // getGroupBalances computes the whole pair ledger (native expenses and
      // shared-expense projections) in the pair ledger's currency. Only the
      // caller's signed net is returned.
      const balances = await getGroupBalances(
        resolved.groupId,
        undefined,
        client,
      )
      const net = balances[resolved.callerLedgerParticipantId]?.total ?? 0
      const projectionIssue = projectionIssueForPair({
        originalLegAmounts: originalLegAmountsByPeer.get(peerId) ?? [],
        originalCurrency,
        pairCurrency: resolved.currency,
        snapshots,
      })
      const projectionComplete = projectionIssue == null
      const settled = projectionComplete ? net === 0 : net === 0 ? null : false
      friendLedger = {
        groupId: resolved.groupId,
        pending: resolved.pending,
        currency: resolved.currency.currency,
        currencyCode: resolved.currency.currencyCode,
        net,
        projectionComplete,
        projectionIssue,
        settled,
      }
    }

    const pending = accumulator.eligibility.pending
    pairs.push({
      participantId: peerId,
      accountId: pending ? null : accumulator.peer.accountId,
      name: participantName(accumulator.peer, pending, pendingDisplayByGroupId),
      image: accumulator.peer.account?.image ?? null,
      pending,
      obligations: accumulator.obligations,
      friendLedger,
    })
  }

  return { ...emptyResult, pairs }
}
