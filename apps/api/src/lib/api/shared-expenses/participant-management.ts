import { createHash } from 'node:crypto'

import { TRPCError } from '@trpc/server'
import { EncryptJWT, jwtDecrypt } from 'jose'
import { z } from 'zod'

import { GroupType, prisma } from '@spliit/db'
import type { Prisma } from '@spliit/db'
import {
  getBalances,
  getExpenseObligations,
  type BalanceExpense,
  type Balances,
} from '@spliit/domain'
import type { ExpenseChangedField } from '@spliit/domain/activities'
import type { SpliitBoss } from '@spliit/jobs'

import { env } from '../../env'
import { getApiBoss } from '../boss'
import {
  balanceExpenseSelect,
  toBalanceExpense,
} from '../selects/balance-expense'
import { randomId } from '../shared'
import {
  friendPairKey,
  lockSharedExpense,
  persistSharedExpenseFxSnapshots,
  prepareSharedExpenseFxForWrite,
  sharedExpenseParticipantSelect,
  type SharedExpenseClient,
  type SharedExpenseParticipantRow,
  type TxClient,
} from './access'
import { recordSharedExpenseParticipantUpdateActivity } from './activity'
import {
  getOldAffectedPairGroups,
  reconcileSharedExpensePairLedgers,
} from './balances'
import {
  normalizeSharedExpenseCurrency,
  parseSharedExpenseFxSnapshots,
  serializeSharedExpenseFxSnapshots,
  type SharedExpenseFxServiceOptions,
  type StoredSharedExpenseFxSnapshots,
} from './fx'
import { assertSharedExpenseFxWriteConsistent } from './fx-write-guard'
import { SharedExpenseVersionConflictError } from './mutations'
import {
  planSharedExpenseParticipantChange,
  type ParticipantAllocationPlan,
  type ParticipantChangeBlocker,
  type ParticipantReallocation,
  type ParticipantTargetRef,
  type PlannedAddedParticipant,
  type PlanParticipantChangeResult,
} from './participant-reallocation'
import { listShareableFriends } from './queries'
import {
  resolveShareableFriendFromGroup,
  shareableFriendGroupSelect,
  type ShareableFriend,
} from './shareable-friends'

export type SharedExpenseParticipantBalance = {
  paidMinor: number
  owedMinor: number
  netMinor: number
}

export type SharedExpenseParticipantManagerParticipant = {
  id: string
  accountId: string | null
  name: string
  image: string | null
  pending: boolean
  friendGroupId: string | null
  requiresPaidByReallocation: boolean
  requiresPaidForReallocation: boolean
  balance: SharedExpenseParticipantBalance
}

export type SharedExpenseParticipantManagerFriend = {
  friendGroupId: string
  accountId: string | null
  name: string
  image: string | null
  currency: string
  currencyCode: string | null
  pending: boolean
  alreadyParticipant: boolean
}

export type SharedExpenseParticipantManagerState = {
  sharedExpenseId: string
  isDraft: boolean
  version: number | null
  currency: string
  currencyCode: string | null
  participants: SharedExpenseParticipantManagerParticipant[]
  availableFriends: SharedExpenseParticipantManagerFriend[]
}

export type SharedExpenseParticipantChangeInput = {
  sharedExpenseId: string
  expectedVersion: number | null
  addFriendGroupIds: string[]
  removeParticipantIds: string[]
  reallocation: ParticipantReallocation
}

export type SharedExpenseParticipantPreviewEntry = {
  id: string
  accountId: string | null
  name: string
  image: string | null
  pending: boolean
  friendGroupId: string | null
  requiresPaidByReallocation: boolean
  requiresPaidForReallocation: boolean
  change: 'keep' | 'add' | 'restore' | 'remove'
  before: SharedExpenseParticipantBalance | null
  after: SharedExpenseParticipantBalance | null
}

export type SharedExpenseParticipantBlockerOutput = {
  code: ParticipantChangeBlocker['code']
  message: string
  participantId: string | null
  side: ParticipantChangeBlocker['side']
}

export type SharedExpenseParticipantPreview = {
  sharedExpenseId: string
  isDraft: boolean
  expectedVersion: number | null
  currency: string
  currencyCode: string | null
  participants: SharedExpenseParticipantPreviewEntry[]
  removedParticipantIds: string[]
  added: Array<{
    friendGroupId: string
    participantId: string
    name: string
    pending: boolean
  }>
  allocations: {
    paidBy: Array<{ participantId: string; shares: number }>
    paidFor: Array<{ participantId: string; shares: number }>
    items: Array<{
      itemId: string
      paidFor: Array<{ participantId: string; shares: number }>
    }>
    itemizedRemainder: {
      splitMode:
        | 'EVENLY'
        | 'BY_SHARES'
        | 'BY_PERCENTAGE'
        | 'BY_AMOUNT'
        | 'ITEMIZED'
      allocationMode: 'CUSTOM' | 'PROPORTIONAL'
      paidFor: Array<{ participantId: string; shares: number }>
    } | null
  } | null
  obligations: {
    before: Array<{ from: string; to: string; amountMinor: number }>
    after: Array<{ from: string; to: string; amountMinor: number }> | null
  }
  blockers: SharedExpenseParticipantBlockerOutput[]
  canSave: boolean
  summary: string
}

export type SharedExpenseParticipantConfirmResult = {
  sharedExpenseId: string
  expenseId: string | null
  version: number | null
}

const participantExpenseSelect = {
  ...balanceExpenseSelect,
  version: true,
  title: true,
  items: {
    select: {
      id: true,
      title: true,
      unitPrice: true,
      quantity: true,
      amount: true,
      splitMode: true,
      createdAt: true,
      paidFor: {
        select: { ledgerParticipantId: true, shares: true },
      },
    },
  },
} satisfies Prisma.ExpenseSelect

const managerSharedExpenseSelect = {
  id: true,
  ledgerId: true,
  expenseId: true,
  createdByAccountId: true,
  updatedAt: true,
  fxSnapshots: true,
  ledger: { select: { id: true, currency: true, currencyCode: true } },
  expense: { select: participantExpenseSelect },
  participants: {
    select: sharedExpenseParticipantSelect,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
} satisfies Prisma.SharedExpenseSelect

type ManagerSharedExpense = Prisma.SharedExpenseGetPayload<{
  select: typeof managerSharedExpenseSelect
}>
type ManagerExpenseRow = NonNullable<ManagerSharedExpense['expense']>

type ResolvedAddedFriend = ShareableFriend & { stateHash: string }

function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function friendStateHash(friend: ShareableFriend): string {
  return hashJson({
    friendGroupId: friend.friendGroupId,
    accountId: friend.accountId,
    name: friend.name,
    image: friend.image,
    currency: friend.currency,
    currencyCode: friend.currencyCode,
    pending: friend.pending,
  })
}

function storedFxForFingerprint(value: unknown): unknown {
  return serializeSharedExpenseFxSnapshots(parseSharedExpenseFxSnapshots(value))
}

function sortedShareRows(
  rows: Array<{ ledgerParticipantId: string; shares: number }>,
): Array<[string, number]> {
  return [...rows]
    .sort((left, right) =>
      left.ledgerParticipantId.localeCompare(right.ledgerParticipantId),
    )
    .map((row) => [row.ledgerParticipantId, row.shares])
}

function sameShareRows(
  left: Array<{ ledgerParticipantId: string; shares: number }>,
  right: Array<{ ledgerParticipantId: string; shares: number }>,
): boolean {
  return (
    JSON.stringify(sortedShareRows(left)) ===
    JSON.stringify(sortedShareRows(right))
  )
}

function participantStateFingerprint(shared: ManagerSharedExpense): string {
  return hashJson({
    id: shared.id,
    expenseId: shared.expenseId,
    version: shared.expense?.version ?? null,
    updatedAt: shared.updatedAt.toISOString(),
    fxSnapshots: storedFxForFingerprint(shared.fxSnapshots),
    ledger: {
      id: shared.ledger.id,
      currency: shared.ledger.currency,
      currencyCode: shared.ledger.currencyCode ?? null,
    },
    participants: shared.participants.map((participant) => [
      participant.id,
      participant.ledgerParticipantId,
      participant.accountId,
      participant.pendingFriendGroupId,
      participant.removedAt?.toISOString() ?? null,
    ]),
    expense: shared.expense
      ? {
          amount: shared.expense.amount,
          originalAmount: shared.expense.originalAmount,
          originalCurrency: shared.expense.originalCurrency,
          conversionRate: shared.expense.conversionRate,
          conversionSource: shared.expense.conversionSource,
          splitMode: shared.expense.splitMode,
          paidBySplitMode: shared.expense.paidBySplitMode,
          paidByList: sortedShareRows(shared.expense.paidByList),
          paidFor: sortedShareRows(shared.expense.paidFor),
          items: [...shared.expense.items]
            .sort(
              (left, right) =>
                left.createdAt.getTime() - right.createdAt.getTime() ||
                left.id.localeCompare(right.id),
            )
            .map((item) => [
              item.id,
              item.amount,
              item.splitMode,
              sortedShareRows(item.paidFor),
            ]),
          itemizedRemainder: shared.expense.itemizedRemainder
            ? {
                splitMode: shared.expense.itemizedRemainder.splitMode,
                allocationMode: shared.expense.itemizedRemainder.allocationMode,
                paidFor: sortedShareRows(
                  shared.expense.itemizedRemainder.paidFor,
                ),
              }
            : null,
        }
      : null,
  })
}

function planHash(plan: PlanParticipantChangeResult): string {
  return hashJson({
    finalParticipants: plan.finalParticipants.map((participant) => [
      participant.ledgerParticipantId,
      participant.sharedExpenseParticipantId,
      participant.accountId,
      participant.pendingFriendGroupId,
      participant.pending,
      participant.added,
      participant.revive,
    ]),
    removedParticipantIds: [...plan.removedParticipantIds].sort(),
    addedParticipants: plan.addedParticipants.map((participant) => [
      participant.friendGroupId,
      participant.ledgerParticipantId,
      participant.sharedExpenseParticipantId,
      participant.accountId,
      participant.pendingFriendGroupId,
      participant.pending,
      participant.revive,
    ]),
    allocation: plan.allocation
      ? {
          paidBy: sortedShareRows(plan.allocation.paidByList),
          paidFor: sortedShareRows(plan.allocation.paidForList),
          items: plan.allocation.items.map((item) => [
            item.id,
            item.splitMode,
            item.amount,
            sortedShareRows(item.paidFor),
          ]),
          itemizedRemainder: plan.allocation.itemizedRemainder
            ? {
                splitMode: plan.allocation.itemizedRemainder.splitMode,
                allocationMode:
                  plan.allocation.itemizedRemainder.allocationMode,
                paidFor: sortedShareRows(
                  plan.allocation.itemizedRemainder.paidFor,
                ),
              }
            : null,
        }
      : null,
  })
}

function isPendingParticipant(participant: {
  accountId: string | null
  pendingFriendGroupId: string | null
  removedAt: Date | null
}): boolean {
  return (
    participant.accountId == null &&
    participant.pendingFriendGroupId != null &&
    participant.removedAt == null
  )
}

function participantName(participant: {
  account: { name: string } | null
  ledgerParticipant: { displayName: string | null }
}): string {
  return (
    participant.account?.name ||
    participant.ledgerParticipant.displayName ||
    'Deleted member'
  )
}

function plannerParticipant(participant: SharedExpenseParticipantRow) {
  return {
    ledgerParticipantId: participant.ledgerParticipantId,
    sharedExpenseParticipantId: participant.id,
    accountId: participant.accountId,
    pendingFriendGroupId: participant.pendingFriendGroupId ?? null,
    removedAt: participant.removedAt,
    name: participantName(participant),
    image: participant.account?.image ?? null,
  }
}

function plannerExpense(expense: ManagerExpenseRow) {
  return {
    id: expense.id,
    amount: expense.amount,
    originalAmount: expense.originalAmount,
    splitMode: expense.splitMode,
    paidBySplitMode: expense.paidBySplitMode,
    paidByList: expense.paidByList.map((row) => ({
      ledgerParticipantId: row.ledgerParticipantId,
      shares: row.shares,
    })),
    paidFor: expense.paidFor.map((row) => ({
      ledgerParticipantId: row.ledgerParticipantId,
      shares: row.shares,
    })),
    items: [...expense.items]
      .sort(
        (left, right) =>
          left.createdAt.getTime() - right.createdAt.getTime() ||
          left.id.localeCompare(right.id),
      )
      .map((item) => ({
        id: item.id,
        title: item.title,
        unitPrice: item.unitPrice,
        quantity: item.quantity,
        amount: item.amount,
        splitMode: item.splitMode,
        paidFor: item.paidFor.map((row) => ({
          ledgerParticipantId: row.ledgerParticipantId,
          shares: row.shares,
        })),
      })),
    itemizedRemainder: expense.itemizedRemainder
      ? {
          splitMode: expense.itemizedRemainder.splitMode,
          allocationMode: expense.itemizedRemainder.allocationMode,
          paidFor: expense.itemizedRemainder.paidFor.map((row) => ({
            ledgerParticipantId: row.ledgerParticipantId,
            shares: row.shares,
          })),
        }
      : null,
  }
}

function balanceExpenseRowFromPlan(
  expense: ManagerExpenseRow,
  allocation: ParticipantAllocationPlan,
) {
  return {
    id: expense.id,
    ledgerId: expense.ledgerId,
    amount: expense.amount,
    createdAt: expense.createdAt,
    expenseDate: expense.expenseDate,
    expenseTimeZone: expense.expenseTimeZone,
    categoryId: expense.categoryId,
    splitMode: expense.splitMode,
    paidBySplitMode: expense.paidBySplitMode,
    originalAmount: expense.originalAmount,
    originalCurrency: expense.originalCurrency,
    conversionRate: expense.conversionRate,
    conversionSource: expense.conversionSource,
    paidByList: allocation.paidByList.map((row) => ({
      ledgerParticipantId: row.ledgerParticipantId,
      shares: row.shares,
    })),
    paidFor: allocation.paidForList.map((row) => ({
      ledgerParticipantId: row.ledgerParticipantId,
      shares: row.shares,
    })),
    items: allocation.items.map((item) => ({
      amount: item.amount,
      splitMode: item.splitMode,
      paidFor: item.paidFor.map((row) => ({
        ledgerParticipantId: row.ledgerParticipantId,
        shares: row.shares,
      })),
    })),
    itemizedRemainder: allocation.itemizedRemainder
      ? {
          splitMode: allocation.itemizedRemainder.splitMode,
          allocationMode: allocation.itemizedRemainder.allocationMode,
          paidFor: allocation.itemizedRemainder.paidFor.map((row) => ({
            ledgerParticipantId: row.ledgerParticipantId,
            shares: row.shares,
          })),
        }
      : null,
  }
}

function safeBalances(expense: BalanceExpense): Balances {
  try {
    return getBalances([expense])
  } catch {
    return {}
  }
}

function balanceEntry(
  balances: Balances,
  participantId: string,
): SharedExpenseParticipantBalance {
  const balance = balances[participantId]
  return {
    paidMinor: balance?.paid ?? 0,
    owedMinor: balance?.paidFor ?? 0,
    netMinor: balance?.total ?? 0,
  }
}

function safeObligations(
  expense: BalanceExpense,
): Array<{ from: string; to: string; amountMinor: number }> {
  try {
    return getExpenseObligations(expense).map((leg) => ({
      from: leg.from,
      to: leg.to,
      amountMinor: leg.amount,
    }))
  } catch {
    return []
  }
}

function hasPaidByRow(expense: ManagerExpenseRow, participantId: string) {
  return expense.paidByList.some(
    (row) => row.ledgerParticipantId === participantId && row.shares !== 0,
  )
}

function hasAssignedRow(expense: ManagerExpenseRow, participantId: string) {
  return (
    expense.paidFor.some(
      (row) => row.ledgerParticipantId === participantId && row.shares !== 0,
    ) ||
    expense.items.some((item) =>
      item.paidFor.some(
        (row) => row.ledgerParticipantId === participantId && row.shares !== 0,
      ),
    ) ||
    Boolean(
      expense.itemizedRemainder?.paidFor.some(
        (row) => row.ledgerParticipantId === participantId && row.shares !== 0,
      ),
    )
  )
}

function obligationParticipantsFromPlan(
  plan: PlanParticipantChangeResult,
): Array<{
  ledgerParticipantId: string
  accountId: string | null
  removedAt: null
  pendingFriendGroupId: string | null
}> {
  return plan.finalParticipants.map((participant) => ({
    ledgerParticipantId: participant.ledgerParticipantId,
    accountId: participant.pending ? null : participant.accountId,
    removedAt: null,
    pendingFriendGroupId: participant.pendingFriendGroupId,
  }))
}

async function loadManagerContext(args: {
  client: SharedExpenseClient
  sharedExpenseId: string
  accountId: string
  lock: boolean
}): Promise<{ shared: ManagerSharedExpense; me: SharedExpenseParticipantRow }> {
  if (args.lock) {
    await lockSharedExpense(args.client as TxClient, args.sharedExpenseId)
  }
  const shared = await args.client.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: managerSharedExpenseSelect,
  })
  if (!shared) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense not found',
    })
  }
  const activeParticipants = shared.participants.filter(
    (participant) => participant.removedAt === null,
  )
  const me = activeParticipants.find(
    (participant) => participant.accountId === args.accountId,
  )
  if (!me) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Shared expense not found',
    })
  }
  if (
    !shared.createdByAccountId ||
    shared.createdByAccountId !== args.accountId
  ) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Only the creator can manage participants',
    })
  }
  return { shared, me }
}

function assertExpectedVersion(
  shared: ManagerSharedExpense,
  expectedVersion: number | null,
): void {
  const currentVersion = shared.expense?.version ?? null
  if (expectedVersion !== currentVersion) {
    throw new SharedExpenseVersionConflictError()
  }
}

async function resolveAddedFriends(args: {
  client: SharedExpenseClient
  friendGroupIds: string[]
  accountId: string
  now: Date
}): Promise<ResolvedAddedFriend[]> {
  const groups = await args.client.group.findMany({
    where: { id: { in: args.friendGroupIds } },
    select: shareableFriendGroupSelect,
  })
  const byId = new Map(groups.map((group) => [group.id, group]))
  const resolved: ResolvedAddedFriend[] = []
  const seenAccounts = new Set<string>()
  const seenPendingGroups = new Set<string>()
  for (const friendGroupId of args.friendGroupIds) {
    const group = byId.get(friendGroupId)
    if (!group) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'One or more selected friends could not be found',
      })
    }
    const friend = resolveShareableFriendFromGroup(
      group,
      args.accountId,
      args.now,
    )
    if (!friend) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'Selected friends must have an active friend ledger or a pending invitation',
      })
    }
    if (friend.accountId === args.accountId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'You cannot share an expense with yourself',
      })
    }
    if (friend.accountId != null) {
      if (seenAccounts.has(friend.accountId)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Duplicate friend selections are not allowed',
        })
      }
      seenAccounts.add(friend.accountId)
    } else {
      if (seenPendingGroups.has(friend.friendGroupId)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Duplicate friend selections are not allowed',
        })
      }
      seenPendingGroups.add(friend.friendGroupId)
    }
    resolved.push({ ...friend, stateHash: friendStateHash(friend) })
  }
  return resolved
}

function assertAddedNotActive(args: {
  activeParticipants: SharedExpenseParticipantRow[]
  resolvedFriends: ResolvedAddedFriend[]
}): void {
  for (const friend of args.resolvedFriends) {
    const duplicate = args.activeParticipants.some((participant) => {
      if (friend.pending) {
        return (
          participant.accountId === null &&
          participant.pendingFriendGroupId === friend.friendGroupId
        )
      }
      return participant.accountId === friend.accountId
    })
    if (duplicate) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `${friend.name} is already a participant on this shared expense`,
      })
    }
  }
}

function dormantMatchesFriend(
  participant: SharedExpenseParticipantRow,
  friend: ShareableFriend,
): boolean {
  if (participant.removedAt == null) return false
  if (friend.pending) {
    return (
      participant.accountId === null &&
      participant.pendingFriendGroupId === friend.friendGroupId
    )
  }
  return participant.accountId === friend.accountId
}

function buildAddedPlan(args: {
  resolvedFriends: ResolvedAddedFriend[]
  shared: ManagerSharedExpense
}): PlannedAddedParticipant[] {
  const usedDormant = new Set<string>()
  return args.resolvedFriends.map((friend) => {
    const existing = args.shared.participants.find(
      (participant) =>
        !usedDormant.has(participant.id) &&
        dormantMatchesFriend(participant, friend),
    )
    if (existing) {
      usedDormant.add(existing.id)
      return {
        friendGroupId: friend.friendGroupId,
        ledgerParticipantId: existing.ledgerParticipantId,
        sharedExpenseParticipantId: existing.id,
        accountId: friend.accountId,
        pendingFriendGroupId: friend.pending ? friend.friendGroupId : null,
        name: friend.name,
        image: friend.image,
        pending: friend.pending,
        revive: true,
      }
    }
    return {
      friendGroupId: friend.friendGroupId,
      ledgerParticipantId: randomId(),
      sharedExpenseParticipantId: randomId(),
      accountId: friend.accountId,
      pendingFriendGroupId: friend.pending ? friend.friendGroupId : null,
      name: friend.name,
      image: friend.image,
      pending: friend.pending,
      revive: false,
    }
  })
}

function rebuildAddedPlanForConfirm(args: {
  resolvedFriends: ResolvedAddedFriend[]
  shared: ManagerSharedExpense
  claimedPlan: Array<{
    friendGroupId: string
    ledgerParticipantId: string
    sharedExpenseParticipantId: string
    revive: boolean
  }>
}): PlannedAddedParticipant[] {
  const usedDormant = new Set<string>()
  if (args.claimedPlan.length !== args.resolvedFriends.length) {
    throw new SharedExpenseVersionConflictError()
  }
  return args.resolvedFriends.map((friend, index) => {
    const claimed = args.claimedPlan[index]!
    if (claimed.friendGroupId !== friend.friendGroupId) {
      throw new SharedExpenseVersionConflictError()
    }
    const existing = args.shared.participants.find(
      (participant) =>
        !usedDormant.has(participant.id) &&
        dormantMatchesFriend(participant, friend),
    )
    if (claimed.revive) {
      if (
        !existing ||
        existing.id !== claimed.sharedExpenseParticipantId ||
        existing.ledgerParticipantId !== claimed.ledgerParticipantId
      ) {
        throw new SharedExpenseVersionConflictError()
      }
      usedDormant.add(existing.id)
      return {
        friendGroupId: friend.friendGroupId,
        ledgerParticipantId: existing.ledgerParticipantId,
        sharedExpenseParticipantId: existing.id,
        accountId: friend.accountId,
        pendingFriendGroupId: friend.pending ? friend.friendGroupId : null,
        name: friend.name,
        image: friend.image,
        pending: friend.pending,
        revive: true,
      }
    }
    if (existing) throw new SharedExpenseVersionConflictError()
    return {
      friendGroupId: friend.friendGroupId,
      ledgerParticipantId: claimed.ledgerParticipantId,
      sharedExpenseParticipantId: claimed.sharedExpenseParticipantId,
      accountId: friend.accountId,
      pendingFriendGroupId: friend.pending ? friend.friendGroupId : null,
      name: friend.name,
      image: friend.image,
      pending: friend.pending,
      revive: false,
    }
  })
}

function normalizeReallocation(
  reallocation: Partial<ParticipantReallocation> | undefined,
): ParticipantReallocation {
  return {
    paidBy: reallocation?.paidBy ?? [],
    paidFor: reallocation?.paidFor ?? [],
    includeAddedInPaidFor: reallocation?.includeAddedInPaidFor === true,
  }
}

function assertNoDuplicates(values: string[], message: string): void {
  if (new Set(values).size !== values.length) {
    throw new TRPCError({ code: 'BAD_REQUEST', message })
  }
}

function findFriendGroupsForParticipants(
  client: SharedExpenseClient,
  participants: Array<{
    accountId: string | null
    pendingFriendGroupId: string | null
    removedAt?: Date | null
  }>,
): Promise<string[]> {
  const active = participants.filter(
    (participant) => participant.removedAt == null,
  )
  const accountIds = [
    ...new Set(
      active
        .map((participant) => participant.accountId)
        .filter((id): id is string => id != null),
    ),
  ]
  const pairKeys: string[] = []
  for (let left = 0; left < accountIds.length; left++) {
    for (let right = left + 1; right < accountIds.length; right++) {
      pairKeys.push(friendPairKey(accountIds[left]!, accountIds[right]!))
    }
  }
  const pendingGroupIds = [
    ...new Set(
      active
        .map((participant) => participant.pendingFriendGroupId)
        .filter((id): id is string => id != null),
    ),
  ]
  const or: Prisma.GroupWhereInput[] = []
  if (pairKeys.length > 0) {
    or.push({ friendPairKey: { in: pairKeys } })
  }
  if (pendingGroupIds.length > 0) {
    or.push({ id: { in: pendingGroupIds } })
  }
  if (or.length === 0) return Promise.resolve([])
  return client.group
    .findMany({
      where: { groupType: GroupType.FRIEND, OR: or },
      select: { id: true },
    })
    .then((groups) => groups.map((group) => group.id))
}

function buildParticipantPreviewEntries(args: {
  shared: ManagerSharedExpense
  plan: PlanParticipantChangeResult
  beforeBalances: ReturnType<typeof safeBalances>
  afterBalances: ReturnType<typeof safeBalances> | null
}): SharedExpenseParticipantPreviewEntry[] {
  const { shared, plan, beforeBalances, afterBalances } = args
  const removedSet = new Set(plan.removedParticipantIds)
  const activeParticipants = shared.participants.filter(
    (participant) => participant.removedAt === null,
  )
  const entries: SharedExpenseParticipantPreviewEntry[] =
    activeParticipants.map((participant) => {
      const id = participant.ledgerParticipantId
      const change = removedSet.has(id) ? 'remove' : 'keep'
      return {
        id,
        accountId: participant.accountId,
        name: participantName(participant),
        image: participant.account?.image ?? null,
        pending: isPendingParticipant(participant),
        friendGroupId: participant.pendingFriendGroupId ?? null,
        requiresPaidByReallocation: shared.expense
          ? hasPaidByRow(shared.expense, id)
          : false,
        requiresPaidForReallocation: shared.expense
          ? hasAssignedRow(shared.expense, id)
          : false,
        change,
        before: shared.expense ? balanceEntry(beforeBalances, id) : null,
        after:
          plan.allocation && afterBalances && change !== 'remove'
            ? balanceEntry(afterBalances, id)
            : null,
      }
    })
  for (const added of plan.addedParticipants) {
    entries.push({
      id: added.ledgerParticipantId,
      accountId: added.accountId,
      name: added.name,
      image: added.image,
      pending: added.pending,
      friendGroupId: added.friendGroupId,
      requiresPaidByReallocation: false,
      requiresPaidForReallocation: false,
      change: added.revive ? 'restore' : 'add',
      before: null,
      after:
        plan.allocation && afterBalances
          ? balanceEntry(afterBalances, added.ledgerParticipantId)
          : null,
    })
  }
  return entries
}

function previewSummary(args: {
  shared: ManagerSharedExpense
  plan: PlanParticipantChangeResult
}): string {
  const { shared, plan } = args
  const removedSet = new Set(plan.removedParticipantIds)
  const activeParticipants = shared.participants.filter(
    (participant) => participant.removedAt === null,
  )
  const addedNames = plan.addedParticipants.map(
    (participant) => participant.name,
  )
  const removedNames = activeParticipants
    .filter((participant) => removedSet.has(participant.ledgerParticipantId))
    .map(participantName)
  const parts: string[] = []
  if (addedNames.length > 0) parts.push(`add ${addedNames.join(', ')}`)
  if (removedNames.length > 0) parts.push(`remove ${removedNames.join(', ')}`)
  const title = shared.expense?.title ?? 'shared expense'
  let summary = `Update participants for ${JSON.stringify(title)}: ${parts.join('; ') || 'no participant changes'}.`
  if (
    plan.allocation &&
    (plan.allocation.paidByList.length > 0 ||
      plan.allocation.paidForList.length > 0)
  ) {
    summary += ' Review the reallocated paid amounts and shares.'
  }
  return summary.length > 4096 ? summary.slice(0, 4093) + '…' : summary
}

const participantTargetRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('participant'), id: z.string().min(1) }),
  z.object({ kind: z.literal('friendGroup'), id: z.string().min(1) }),
])

const participantReallocationSchema = z.object({
  paidBy: z.array(
    z.object({
      fromParticipantId: z.string().min(1),
      to: z.array(participantTargetRefSchema),
    }),
  ),
  paidFor: z.array(
    z.object({
      fromParticipantId: z.string().min(1),
      to: z.array(participantTargetRefSchema),
    }),
  ),
  includeAddedInPaidFor: z.boolean(),
})

const participantClaimsSchema = z.object({
  v: z.literal(1),
  accountId: z.string().min(1),
  sharedExpenseId: z.string().min(1),
  expectedVersion: z.number().int().positive().nullable(),
  fingerprint: z.string().min(1),
  addFriendGroupIds: z.array(z.string().min(1)),
  removeParticipantIds: z.array(z.string().min(1)),
  reallocation: participantReallocationSchema,
  addedFriendHashes: z.array(
    z.object({
      friendGroupId: z.string().min(1),
      stateHash: z.string().min(1),
    }),
  ),
  addedPlan: z.array(
    z.object({
      friendGroupId: z.string().min(1),
      ledgerParticipantId: z.string().min(1),
      sharedExpenseParticipantId: z.string().min(1),
      revive: z.boolean(),
    }),
  ),
  planHash: z.string().min(1),
  fxSnapshots: z.unknown().nullable(),
  summary: z.string().min(1).max(4096),
})

type ParticipantClaims = z.infer<typeof participantClaimsSchema>

function participantTokenKey() {
  const secret =
    env.ASSISTANT_CONFIRMATION_SECRET ??
    'spliit-assistant-development-secret-change-me'
  return createHash('sha256')
    .update(`spliit:shared-expense-participants:v1:${secret}`)
    .digest()
}

async function sealParticipantClaims(
  claims: Omit<ParticipantClaims, 'v'>,
): Promise<string> {
  return new EncryptJWT({
    v: 1,
    ...claims,
  })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime('15m')
    .encrypt(participantTokenKey())
}

export async function openSharedExpenseParticipantChangeForAccount(
  confirmationToken: string,
  accountId: string,
): Promise<ParticipantClaims> {
  let claims: ParticipantClaims
  try {
    const { payload } = await jwtDecrypt(
      confirmationToken,
      participantTokenKey(),
      {
        clockTolerance: 5,
      },
    )
    claims = participantClaimsSchema.parse(payload)
  } catch {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'This participant preview expired or is invalid. Ask for a fresh preview.',
    })
  }
  if (claims.accountId !== accountId) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'This participant preview belongs to another account',
    })
  }
  return claims
}

export async function getSharedExpenseParticipantManagerState(args: {
  sharedExpenseId: string
  accountId: string
}): Promise<SharedExpenseParticipantManagerState> {
  const { shared } = await loadManagerContext({
    client: prisma,
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
    lock: false,
  })
  const { friends } = await listShareableFriends(args.accountId)
  const activeParticipants = shared.participants.filter(
    (participant) => participant.removedAt === null,
  )
  const balances = shared.expense
    ? safeBalances(toBalanceExpense(shared.expense))
    : {}
  const activeAccounts = new Set(
    activeParticipants
      .map((participant) => participant.accountId)
      .filter((id): id is string => id != null),
  )
  const activePendingGroups = new Set(
    activeParticipants
      .map((participant) => participant.pendingFriendGroupId)
      .filter((id): id is string => id != null),
  )
  return {
    sharedExpenseId: shared.id,
    isDraft: shared.expense === null,
    version: shared.expense?.version ?? null,
    currency: shared.ledger.currency,
    currencyCode: shared.ledger.currencyCode ?? null,
    participants: activeParticipants.map((participant) => ({
      id: participant.ledgerParticipantId,
      accountId: participant.accountId,
      name: participantName(participant),
      image: participant.account?.image ?? null,
      pending: isPendingParticipant(participant),
      friendGroupId: participant.pendingFriendGroupId ?? null,
      requiresPaidByReallocation: shared.expense
        ? hasPaidByRow(shared.expense, participant.ledgerParticipantId)
        : false,
      requiresPaidForReallocation: shared.expense
        ? hasAssignedRow(shared.expense, participant.ledgerParticipantId)
        : false,
      balance: balanceEntry(balances, participant.ledgerParticipantId),
    })),
    availableFriends: friends
      .filter((friend) => friend.accountId !== args.accountId)
      .map((friend) => ({
        ...friend,
        alreadyParticipant: friend.pending
          ? activePendingGroups.has(friend.friendGroupId)
          : friend.accountId != null && activeAccounts.has(friend.accountId),
      })),
  }
}

export async function prepareSharedExpenseParticipantChange(
  args: SharedExpenseParticipantChangeInput & {
    accountId: string
    todayIso?: string
    fx?: SharedExpenseFxServiceOptions
    now?: Date
  },
): Promise<{
  preview: SharedExpenseParticipantPreview
  confirmationToken: string | null
}> {
  const addFriendGroupIds = args.addFriendGroupIds ?? []
  const removeParticipantIds = args.removeParticipantIds ?? []
  const reallocation = normalizeReallocation(args.reallocation)
  assertNoDuplicates(
    addFriendGroupIds,
    'Duplicate friend selections are not allowed',
  )
  assertNoDuplicates(
    removeParticipantIds,
    'Duplicate participant removals are not allowed',
  )
  if (addFriendGroupIds.length === 0 && removeParticipantIds.length === 0) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Select at least one participant change',
    })
  }

  const { shared, me } = await loadManagerContext({
    client: prisma,
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
    lock: false,
  })
  assertExpectedVersion(shared, args.expectedVersion)

  const activeParticipants = shared.participants.filter(
    (participant) => participant.removedAt === null,
  )
  const activeByLedgerId = new Map(
    activeParticipants.map((participant) => [
      participant.ledgerParticipantId,
      participant,
    ]),
  )
  for (const id of removeParticipantIds) {
    if (!activeByLedgerId.has(id)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message:
          'One or more selected participants are no longer active on this shared expense',
      })
    }
  }

  const now = args.now ?? new Date()
  const resolvedFriends = await resolveAddedFriends({
    client: prisma,
    friendGroupIds: addFriendGroupIds,
    accountId: args.accountId,
    now,
  })
  assertAddedNotActive({ activeParticipants, resolvedFriends })
  const addedPlan = buildAddedPlan({ resolvedFriends, shared })

  const plan = planSharedExpenseParticipantChange({
    expense: shared.expense ? plannerExpense(shared.expense) : null,
    participants: shared.participants.map(plannerParticipant),
    removeParticipantIds,
    added: addedPlan,
    reallocation,
    creatorParticipantId: me.ledgerParticipantId,
  })

  const beforeExpense = shared.expense ? toBalanceExpense(shared.expense) : null
  const beforeBalances = beforeExpense ? safeBalances(beforeExpense) : {}
  const afterExpense =
    shared.expense && plan.allocation
      ? toBalanceExpense(
          balanceExpenseRowFromPlan(shared.expense, plan.allocation),
        )
      : null
  const afterBalances =
    afterExpense && plan.blockers.length === 0
      ? safeBalances(afterExpense)
      : null
  const beforeObligations = beforeExpense ? safeObligations(beforeExpense) : []
  const afterObligations =
    afterExpense && plan.blockers.length === 0
      ? safeObligations(afterExpense)
      : null

  let storedFxSnapshots: StoredSharedExpenseFxSnapshots | null = null
  if (shared.expense && plan.allocation && plan.blockers.length === 0) {
    const preparation = await prepareSharedExpenseFxForWrite({
      client: prisma,
      expense: balanceExpenseRowFromPlan(shared.expense, plan.allocation),
      participants: obligationParticipantsFromPlan(plan),
      sharedLedger: normalizeSharedExpenseCurrency(shared.ledger),
      existingFxSnapshots: shared.fxSnapshots,
      preserveExisting: true,
      todayIso: args.todayIso,
      fx: args.fx,
    })
    storedFxSnapshots = preparation.storedSnapshots
  }

  const preview: SharedExpenseParticipantPreview = {
    sharedExpenseId: shared.id,
    isDraft: shared.expense === null,
    expectedVersion: args.expectedVersion,
    currency: shared.ledger.currency,
    currencyCode: shared.ledger.currencyCode ?? null,
    participants: buildParticipantPreviewEntries({
      shared,
      plan,
      beforeBalances,
      afterBalances,
    }),
    removedParticipantIds: plan.removedParticipantIds,
    added: plan.addedParticipants.map((participant) => ({
      friendGroupId: participant.friendGroupId,
      participantId: participant.ledgerParticipantId,
      name: participant.name,
      pending: participant.pending,
    })),
    allocations: plan.allocation
      ? {
          paidBy: plan.allocation.paidByList.map((row) => ({
            participantId: row.ledgerParticipantId,
            shares: row.shares,
          })),
          paidFor: plan.allocation.paidForList.map((row) => ({
            participantId: row.ledgerParticipantId,
            shares: row.shares,
          })),
          items: plan.allocation.items.map((item) => ({
            itemId: item.id,
            paidFor: item.paidFor.map((row) => ({
              participantId: row.ledgerParticipantId,
              shares: row.shares,
            })),
          })),
          itemizedRemainder: plan.allocation.itemizedRemainder
            ? {
                splitMode: plan.allocation.itemizedRemainder.splitMode,
                allocationMode:
                  plan.allocation.itemizedRemainder.allocationMode,
                paidFor: plan.allocation.itemizedRemainder.paidFor.map(
                  (row) => ({
                    participantId: row.ledgerParticipantId,
                    shares: row.shares,
                  }),
                ),
              }
            : null,
        }
      : null,
    obligations: {
      before: beforeObligations,
      after: afterObligations,
    },
    blockers: plan.blockers.map((entry) => ({
      code: entry.code,
      message: entry.message,
      participantId: entry.participantId,
      side: entry.side,
    })),
    canSave: plan.blockers.length === 0,
    summary: previewSummary({ shared, plan }),
  }

  if (plan.blockers.length > 0) {
    return { preview, confirmationToken: null }
  }

  const claims = {
    accountId: args.accountId,
    sharedExpenseId: shared.id,
    expectedVersion: args.expectedVersion,
    fingerprint: participantStateFingerprint(shared),
    addFriendGroupIds,
    removeParticipantIds,
    reallocation,
    addedFriendHashes: resolvedFriends.map((friend) => ({
      friendGroupId: friend.friendGroupId,
      stateHash: friend.stateHash,
    })),
    addedPlan: plan.addedParticipants.map((participant) => ({
      friendGroupId: participant.friendGroupId,
      ledgerParticipantId: participant.ledgerParticipantId,
      sharedExpenseParticipantId: participant.sharedExpenseParticipantId,
      revive: participant.revive,
    })),
    planHash: planHash(plan),
    fxSnapshots: storedFxSnapshots,
    summary: preview.summary,
  }
  const confirmationToken = await sealParticipantClaims(claims)
  return { preview, confirmationToken }
}

async function applyConfirmedParticipantChange(args: {
  tx: TxClient
  claims: ParticipantClaims
  accountId: string
  notificationBoss: SpliitBoss | null
}): Promise<SharedExpenseParticipantConfirmResult> {
  const { tx, claims, accountId, notificationBoss } = args
  const { shared, me } = await loadManagerContext({
    client: tx,
    sharedExpenseId: claims.sharedExpenseId,
    accountId,
    lock: true,
  })
  assertExpectedVersion(shared, claims.expectedVersion)
  if (participantStateFingerprint(shared) !== claims.fingerprint) {
    throw new SharedExpenseVersionConflictError()
  }
  const now = new Date()
  const resolvedFriends = await resolveAddedFriends({
    client: tx,
    friendGroupIds: claims.addFriendGroupIds,
    accountId,
    now,
  })
  if (resolvedFriends.length !== claims.addedFriendHashes.length) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'A selected friend changed. Ask for a fresh preview.',
    })
  }
  for (let index = 0; index < resolvedFriends.length; index++) {
    const friend = resolvedFriends[index]!
    const claimed = claims.addedFriendHashes[index]!
    if (
      claimed.friendGroupId !== friend.friendGroupId ||
      claimed.stateHash !== friend.stateHash
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'A selected friend changed. Ask for a fresh preview.',
      })
    }
  }
  const activeParticipants = shared.participants.filter(
    (participant) => participant.removedAt === null,
  )
  assertAddedNotActive({ activeParticipants, resolvedFriends })
  const addedPlan = rebuildAddedPlanForConfirm({
    resolvedFriends,
    shared,
    claimedPlan: claims.addedPlan,
  })
  const plan = planSharedExpenseParticipantChange({
    expense: shared.expense ? plannerExpense(shared.expense) : null,
    participants: shared.participants.map(plannerParticipant),
    removeParticipantIds: claims.removeParticipantIds,
    added: addedPlan,
    reallocation: normalizeReallocation(claims.reallocation),
    creatorParticipantId: me.ledgerParticipantId,
  })
  if (plan.blockers.length > 0) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: plan.blockers[0]!.message,
    })
  }
  if (planHash(plan) !== claims.planHash) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'This participant preview is out of date. Ask for a fresh preview.',
    })
  }

  const oldAffected = shared.expense
    ? await getOldAffectedPairGroups({ client: tx, sharedExpenseId: shared.id })
    : null
  const oldParticipationGroups = shared.expense
    ? await findFriendGroupsForParticipants(tx, activeParticipants)
    : []
  const newParticipationGroups = shared.expense
    ? await findFriendGroupsForParticipants(tx, plan.finalParticipants)
    : []

  // Mark removed participants as removed (access revoked).
  const activeByLedgerId = new Map(
    activeParticipants.map((participant) => [
      participant.ledgerParticipantId,
      participant,
    ]),
  )
  for (const id of plan.removedParticipantIds) {
    const row = activeByLedgerId.get(id)
    if (!row) continue
    await tx.sharedExpenseParticipant.update({
      where: { id: row.id },
      data: { removedAt: now },
    })
    await tx.ledgerParticipant.update({
      where: { id: row.ledgerParticipantId },
      data: { removedAt: now },
    })
  }

  // Create or revive added participants.
  for (const added of addedPlan) {
    if (added.revive) {
      await tx.ledgerParticipant.update({
        where: { id: added.ledgerParticipantId },
        data: {
          kind: 'ACCOUNT_MEMBER',
          removedAt: null,
          displayName: added.pending ? added.name : null,
        },
      })
      await tx.sharedExpenseParticipant.update({
        where: { id: added.sharedExpenseParticipantId },
        data: {
          accountId: added.accountId,
          pendingFriendGroupId: added.pending ? added.friendGroupId : null,
          removedAt: null,
        },
      })
    } else {
      await tx.ledgerParticipant.create({
        data: {
          id: added.ledgerParticipantId,
          ledgerId: shared.ledgerId,
          kind: 'ACCOUNT_MEMBER',
          ...(added.pending ? { displayName: added.name } : {}),
        },
      })
      await tx.sharedExpenseParticipant.create({
        data: {
          id: added.sharedExpenseParticipantId,
          sharedExpenseId: shared.id,
          ledgerParticipantId: added.ledgerParticipantId,
          accountId: added.accountId,
          pendingFriendGroupId: added.pending ? added.friendGroupId : null,
        },
      })
    }
  }

  if (shared.expense) {
    if (!plan.allocation) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Participant allocation is missing',
      })
    }
    if (claims.expectedVersion == null) {
      throw new SharedExpenseVersionConflictError()
    }
    const claimed = await tx.expense.updateMany({
      where: {
        id: shared.expense.id,
        ledgerId: shared.ledgerId,
        version: claims.expectedVersion,
      },
      data: { version: { increment: 1 } },
    })
    if (claimed.count !== 1) {
      throw new SharedExpenseVersionConflictError()
    }
    const expenseId = shared.expense.id
    await tx.expensePaidBy.deleteMany({ where: { expenseId } })
    await tx.expensePaidFor.deleteMany({ where: { expenseId } })
    if (plan.allocation.paidByList.length > 0) {
      await tx.expensePaidBy.createMany({
        data: plan.allocation.paidByList.map((row) => ({
          expenseId,
          ledgerParticipantId: row.ledgerParticipantId,
          shares: row.shares,
        })),
      })
    }
    if (plan.allocation.paidForList.length > 0) {
      await tx.expensePaidFor.createMany({
        data: plan.allocation.paidForList.map((row) => ({
          expenseId,
          ledgerParticipantId: row.ledgerParticipantId,
          shares: row.shares,
        })),
      })
    }
    const plannedItemIds = new Set(plan.allocation.items.map((item) => item.id))
    for (const item of plan.allocation.items) {
      const existing = shared.expense.items.find(
        (candidate) => candidate.id === item.id,
      )
      if (existing) {
        await tx.expenseItemPaidFor.deleteMany({
          where: { expenseItemId: item.id },
        })
        if (item.paidFor.length > 0) {
          await tx.expenseItemPaidFor.createMany({
            data: item.paidFor.map((row) => ({
              expenseItemId: item.id,
              ledgerParticipantId: row.ledgerParticipantId,
              shares: row.shares,
            })),
          })
        }
      } else {
        await tx.expenseItem.create({
          data: {
            id: item.id,
            expenseId,
            title: item.title,
            unitPrice: item.unitPrice,
            quantity: item.quantity,
            amount: item.amount,
            splitMode: item.splitMode,
            paidFor:
              item.paidFor.length > 0
                ? {
                    createMany: {
                      data: item.paidFor.map((row) => ({
                        ledgerParticipantId: row.ledgerParticipantId,
                        shares: row.shares,
                      })),
                    },
                  }
                : undefined,
          },
        })
      }
    }
    await tx.expenseItem.deleteMany({
      where: {
        expenseId,
        ...(plannedItemIds.size > 0
          ? { id: { notIn: [...plannedItemIds] } }
          : {}),
      },
    })
    await tx.expenseItemizedRemainder.deleteMany({ where: { expenseId } })
    if (plan.allocation.itemizedRemainder) {
      const remainder = plan.allocation.itemizedRemainder
      await tx.expenseItemizedRemainder.create({
        data: {
          expenseId,
          splitMode: remainder.splitMode,
          allocationMode: remainder.allocationMode,
          ...(remainder.paidFor.length > 0
            ? {
                paidFor: {
                  createMany: {
                    data: remainder.paidFor.map((row) => ({
                      ledgerParticipantId: row.ledgerParticipantId,
                      shares: row.shares,
                    })),
                  },
                },
              }
            : {}),
        },
      })
    }

    const claimedSnapshots =
      claims.fxSnapshots as StoredSharedExpenseFxSnapshots | null
    const preparation = await prepareSharedExpenseFxForWrite({
      client: tx,
      expense: balanceExpenseRowFromPlan(shared.expense, plan.allocation),
      participants: obligationParticipantsFromPlan(plan),
      sharedLedger: normalizeSharedExpenseCurrency(shared.ledger),
      existingFxSnapshots: claimedSnapshots ?? shared.fxSnapshots,
      preserveExisting: true,
    })
    await persistSharedExpenseFxSnapshots({
      tx,
      sharedExpenseId: shared.id,
      snapshots: preparation.storedSnapshots,
    })
    await reconcileSharedExpensePairLedgers({
      tx,
      sharedExpenseId: shared.id,
      currency: shared.ledger.currency,
      currencyCode: shared.ledger.currencyCode ?? null,
      oldPairGroups: [
        ...new Set([
          ...(oldAffected?.pairGroupIds ?? []),
          ...oldParticipationGroups,
          ...newParticipationGroups,
        ]),
      ],
      pairs: preparation.requiredPairs,
      allowMixedCurrency: true,
      pendingGroupIds: preparation.pendingPairs.map(
        (pair) => pair.pendingFriendGroupId,
      ),
    })
    await assertSharedExpenseFxWriteConsistent({
      tx,
      sharedExpenseId: shared.id,
    })

    const removedNames = activeParticipants
      .filter((participant) =>
        plan.removedParticipantIds.includes(participant.ledgerParticipantId),
      )
      .map(participantName)
    const addedNames = plan.addedParticipants.map(
      (participant) => participant.name,
    )
    const paidByChanged = !sameShareRows(
      plan.allocation.paidByList,
      shared.expense.paidByList,
    )
    const changedFields: ExpenseChangedField[] = paidByChanged
      ? ['payers', 'split']
      : ['split']
    await recordSharedExpenseParticipantUpdateActivity({
      tx,
      sharedExpenseId: shared.id,
      ledgerId: shared.ledgerId,
      ledgerCurrencyCode: shared.ledger.currencyCode ?? null,
      actorAccountId: accountId,
      expense: shared.expense,
      addedNames,
      removedNames,
      changedFields,
      affectedParticipants: plan.finalParticipants.map(
        (participant) => participant.ledgerParticipantId,
      ),
      boss: notificationBoss,
    })
  }

  await tx.sharedExpense.update({
    where: { id: shared.id },
    data: { updatedAt: now },
  })

  return {
    sharedExpenseId: shared.id,
    expenseId: shared.expenseId,
    version: shared.expense ? claims.expectedVersion! + 1 : null,
  }
}

export async function confirmSharedExpenseParticipantChange(args: {
  confirmationToken: string
  accountId: string
}): Promise<SharedExpenseParticipantConfirmResult> {
  const claims = await openSharedExpenseParticipantChangeForAccount(
    args.confirmationToken,
    args.accountId,
  )
  const notificationBoss = await getApiBoss()
  return prisma.$transaction((tx) =>
    applyConfirmedParticipantChange({
      tx,
      claims,
      accountId: args.accountId,
      notificationBoss,
    }),
  )
}

export type {
  ParticipantAllocationPlan,
  ParticipantChangeBlocker,
  ParticipantReallocation,
  ParticipantTargetRef,
  PlannedAddedParticipant,
  PlanParticipantChangeResult,
}
