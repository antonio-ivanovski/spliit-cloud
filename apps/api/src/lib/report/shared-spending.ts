import { GroupMemberStatus, GroupType, prisma, type Prisma } from '@spliit/db'
import {
  getBalances,
  type BalanceExpense,
  type ConversionSource,
  type SplitMode,
} from '@spliit/domain'

import {
  balanceExpenseSelect,
  toBalanceExpense,
} from '../api/selects/balance-expense'
import {
  findSharedExpenseFxSnapshot,
  normalizeSharedExpenseCurrency,
  parseSharedExpenseFxSnapshots,
  sameSharedExpenseCurrency,
  tryConvertSharedExpenseObligationAmount,
} from '../api/shared-expenses/fx'
import {
  isPendingSharedParticipant,
  resolvePendingPublicName,
  type PendingPublicDisplayByGroupId,
} from '../api/shared-expenses/pending-public-display'

type SharedExpenseClient = Prisma.TransactionClient | typeof prisma

const sharedSpendingExpenseSelect = {
  ...balanceExpenseSelect,
  title: true,
} satisfies Prisma.ExpenseSelect

type SharedSpendingExpenseRow = Prisma.ExpenseGetPayload<{
  select: typeof sharedSpendingExpenseSelect
}>

const sharedSpendingParticipantSelect = {
  ledgerParticipantId: true,
  accountId: true,
  removedAt: true,
  pendingFriendGroupId: true,
  account: {
    select: { id: true, name: true, image: true },
  },
  ledgerParticipant: {
    select: { displayName: true },
  },
} satisfies Prisma.SharedExpenseParticipantSelect

type SharedSpendingParticipant = Prisma.SharedExpenseParticipantGetPayload<{
  select: typeof sharedSpendingParticipantSelect
}>

const sharedSpendingSelect = {
  id: true,
  expenseId: true,
  fxSnapshots: true,
  ledger: { select: { currency: true, currencyCode: true } },
  participants: {
    select: sharedSpendingParticipantSelect,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
  expense: { select: sharedSpendingExpenseSelect },
} satisfies Prisma.SharedExpenseSelect

export type SharedSpendingActiveMember = {
  accountId: string
  groupLedgerParticipantId: string | null
}

export type SharedSpendingRecord = {
  groupId: string
  sharedExpenseId: string
  expenseId: string
  expense: SharedSpendingExpenseRow
  ledger: { currency: string; currencyCode: string | null }
  participants: SharedSpendingParticipant[]
  viewerAccountId: string
  viewerSharedParticipantId: string
  viewerShare: number
  viewerPaid: number
  activeParticipantAccountIds: string[]
  fxSnapshots?: unknown
}

export type SharedSpendingGroupRow = {
  id: string
  sharedExpenseId: string
  expenseId: string
  title: string
  expenseDate: Date
  createdAt: Date
  expenseTimeZone: string
  categoryId: string
  amount: number
  splitMode: SplitMode
  paidBySplitMode: SplitMode
  originalAmount: number | null
  originalCurrency: string | null
  conversionRate: number | string | null
  conversionSource: ConversionSource | null
  paidByList: Array<{ ledgerParticipantId: string; shares: number }>
  paidFor: Array<{ ledgerParticipantId: string; shares: number }>
  items: Array<{
    amount: number
    splitMode: SplitMode
    paidFor: Array<{ ledgerParticipantId: string; shares: number }>
  }>
  itemizedRemainder: {
    splitMode: SplitMode
    allocationMode?: 'CUSTOM' | 'PROPORTIONAL'
    paidFor: Array<{ ledgerParticipantId: string; shares: number }>
  } | null
  /** Display-only conversion metadata when mapped from another currency. */
  displayOriginalAmount?: number | null
  displayOriginalCurrency?: string | null
  displayConversionRate?: number | string | null
  displayConversionSource?: ConversionSource | null
}

export type SharedSpendingParticipantFallback = {
  name: string
  removed: boolean
  account: { id: string; name: string; image: string | null } | null
}

function compareRecords(a: SharedSpendingRecord, b: SharedSpendingRecord) {
  return (
    a.expense.expenseDate.getTime() - b.expense.expenseDate.getTime() ||
    a.expense.createdAt.getTime() - b.expense.createdAt.getTime() ||
    (a.sharedExpenseId < b.sharedExpenseId
      ? -1
      : a.sharedExpenseId > b.sharedExpenseId
        ? 1
        : 0)
  )
}

function compareRows(a: SharedSpendingGroupRow, b: SharedSpendingGroupRow) {
  return (
    a.expenseDate.getTime() - b.expenseDate.getTime() ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
}

/**
 * Load canonical shared expenses relevant to a FRIEND group and viewer.
 *
 * Only canonical (non-draft) shared expenses where the viewer is an active
 * participant and the expense belongs to the group's active pair (or pending
 * inviter/pending-participant group) are returned. Non-FRIEND groups, inactive
 * viewers, and groups without exactly one or two active account members get no
 * rows. The synthetic balance projections are intentionally not consulted
 * here.
 */
export async function loadSharedSpendingForGroup(args: {
  groupId: string
  groupType: string | null | undefined
  ledger: { currency: string; currencyCode?: string | null } | null
  viewerAccountId: string | null
  activeMembers?: ReadonlyArray<SharedSpendingActiveMember>
  client?: SharedExpenseClient
  asOf?: Date
  excludeExpenseIds?: ReadonlySet<string> | Iterable<string>
}): Promise<{
  activeMembers: SharedSpendingActiveMember[]
  records: SharedSpendingRecord[]
}> {
  const client = args.client ?? prisma
  let activeMembers = args.activeMembers ? [...args.activeMembers] : []

  if (
    args.groupType !== GroupType.FRIEND ||
    !args.ledger ||
    !args.viewerAccountId
  ) {
    return { activeMembers, records: [] }
  }

  if (!args.activeMembers) {
    const members =
      (await client.groupMember.findMany({
        where: { groupId: args.groupId, status: GroupMemberStatus.ACTIVE },
        select: {
          accountId: true,
          ledgerParticipant: { select: { id: true } },
        },
        orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
      })) ?? []
    activeMembers = members.map((member) => ({
      accountId: member.accountId,
      groupLedgerParticipantId: member.ledgerParticipant?.id ?? null,
    }))
  }

  const accounts = activeMembers.map((member) => member.accountId)
  const distinctAccounts = [...new Set(accounts)]
  if (
    activeMembers.length === 0 ||
    distinctAccounts.length !== accounts.length ||
    distinctAccounts.length > 2 ||
    !distinctAccounts.includes(args.viewerAccountId)
  ) {
    return { activeMembers, records: [] }
  }

  const isPendingGroup = distinctAccounts.length === 1
  const peerAccountIds = distinctAccounts.filter(
    (accountId) => accountId !== args.viewerAccountId,
  )
  const peerCondition: Prisma.SharedExpenseWhereInput = isPendingGroup
    ? {
        participants: {
          some: {
            pendingFriendGroupId: args.groupId,
            removedAt: null,
          },
        },
      }
    : {
        participants: {
          some: {
            accountId: { in: peerAccountIds },
            removedAt: null,
          },
        },
      }
  const excluded = new Set<string>(args.excludeExpenseIds ?? [])

  const sharedExpenses =
    (await client.sharedExpense.findMany({
      where: {
        expenseId: { not: null },
        AND: [
          {
            participants: {
              some: { accountId: args.viewerAccountId, removedAt: null },
            },
          },
          peerCondition,
          ...(args.asOf
            ? [{ expense: { is: { expenseDate: { lte: args.asOf } } } }]
            : []),
        ],
      },
      select: sharedSpendingSelect,
    })) ?? []

  const records: SharedSpendingRecord[] = []
  const seenSharedIds = new Set<string>()
  const seenExpenseIds = new Set<string>()
  for (const shared of sharedExpenses) {
    if (!shared.expense || !shared.expenseId) continue
    if (
      excluded.has(shared.id) ||
      excluded.has(shared.expenseId) ||
      excluded.has(shared.expense.id)
    ) {
      continue
    }
    if (seenSharedIds.has(shared.id) || seenExpenseIds.has(shared.expense.id)) {
      continue
    }

    const activeAccountBySharedParticipant = new Map<string, string>()
    let pendingParticipantCount = 0
    for (const participant of shared.participants) {
      if (participant.removedAt != null) continue
      if (participant.pendingFriendGroupId != null) {
        if (
          isPendingGroup &&
          participant.pendingFriendGroupId === args.groupId
        ) {
          pendingParticipantCount += 1
        }
        continue
      }
      if (participant.accountId == null) continue
      activeAccountBySharedParticipant.set(
        participant.ledgerParticipantId,
        participant.accountId,
      )
    }

    const viewerEntry = [...activeAccountBySharedParticipant.entries()].find(
      ([, accountId]) => accountId === args.viewerAccountId,
    )
    if (!viewerEntry) continue

    const activeAccounts = new Set(activeAccountBySharedParticipant.values())
    if (isPendingGroup) {
      if (pendingParticipantCount !== 1) continue
    } else if (
      !distinctAccounts.every((accountId) => activeAccounts.has(accountId))
    ) {
      continue
    }

    const balances = getBalances([toBalanceExpense(shared.expense)])
    const viewerSharedParticipantId = viewerEntry[0]
    const viewerBalance = balances[viewerSharedParticipantId]
    seenSharedIds.add(shared.id)
    seenExpenseIds.add(shared.expense.id)
    records.push({
      groupId: args.groupId,
      sharedExpenseId: shared.id,
      expenseId: shared.expense.id,
      expense: shared.expense,
      ledger: shared.ledger,
      participants: shared.participants,
      viewerAccountId: args.viewerAccountId,
      viewerSharedParticipantId,
      viewerShare: viewerBalance?.paidFor ?? 0,
      viewerPaid: viewerBalance?.paid ?? 0,
      activeParticipantAccountIds: [...activeAccounts],
      fxSnapshots: shared.fxSnapshots,
    })
  }

  records.sort(compareRecords)
  return { activeMembers, records }
}

function reconcileConvertedShares(
  entries: Array<{ ledgerParticipantId: string; shares: number }>,
  target: number,
): void {
  if (entries.length === 0) return
  const total = entries.reduce((sum, entry) => sum + entry.shares, 0)
  const diff = target - total
  if (diff !== 0) entries[0]!.shares += diff
}

/**
 * Map canonical shared expenses into expense rows expressed in the group's
 * ledger currency and ledger participant IDs. Same-currency expenses keep their
 * stored split semantics; cross-currency expenses use only a stored frozen FX
 * snapshot (never live rates) and are skipped when no applicable snapshot
 * exists so amounts are never silently mixed across currencies.
 */
export function mapSharedSpendingToGroupExpenses(args: {
  records: ReadonlyArray<SharedSpendingRecord>
  activeMembers: ReadonlyArray<SharedSpendingActiveMember>
  groupLedger: { currency: string; currencyCode: string | null }
  excludeExpenseIds?: ReadonlySet<string> | Iterable<string>
}): SharedSpendingGroupRow[] {
  const groupCurrency = normalizeSharedExpenseCurrency(args.groupLedger)
  const excluded = new Set<string>(args.excludeExpenseIds ?? [])
  const groupParticipantByAccount = new Map<string, string>()
  for (const member of args.activeMembers) {
    if (member.groupLedgerParticipantId) {
      groupParticipantByAccount.set(
        member.accountId,
        member.groupLedgerParticipantId,
      )
    }
  }

  const rows: SharedSpendingGroupRow[] = []
  const seenSharedIds = new Set<string>()
  const seenExpenseIds = new Set<string>()
  for (const record of args.records) {
    const expense = record.expense
    if (
      excluded.has(record.sharedExpenseId) ||
      excluded.has(record.expenseId) ||
      excluded.has(expense.id)
    ) {
      continue
    }
    if (
      seenSharedIds.has(record.sharedExpenseId) ||
      seenExpenseIds.has(expense.id)
    ) {
      continue
    }

    const participantAccountById = new Map<string, string | null>()
    for (const participant of record.participants) {
      participantAccountById.set(
        participant.ledgerParticipantId,
        participant.accountId ?? null,
      )
    }
    const mapParticipantId = (ledgerParticipantId: string): string => {
      const accountId = participantAccountById.get(ledgerParticipantId)
      if (!accountId) return ledgerParticipantId
      return groupParticipantByAccount.get(accountId) ?? ledgerParticipantId
    }

    const sharedLedger = normalizeSharedExpenseCurrency(record.ledger)
    if (sameSharedExpenseCurrency(sharedLedger, groupCurrency)) {
      rows.push({
        id: record.sharedExpenseId,
        sharedExpenseId: record.sharedExpenseId,
        expenseId: record.expenseId,
        title: expense.title,
        expenseDate: expense.expenseDate,
        createdAt: expense.createdAt,
        expenseTimeZone: expense.expenseTimeZone,
        categoryId: expense.categoryId,
        amount: expense.amount,
        splitMode: expense.splitMode,
        paidBySplitMode: expense.paidBySplitMode,
        originalAmount: expense.originalAmount,
        originalCurrency: expense.originalCurrency,
        conversionRate: expense.conversionRate,
        conversionSource: expense.conversionSource,
        paidByList: expense.paidByList.map((share) => ({
          ledgerParticipantId: mapParticipantId(share.ledgerParticipantId),
          shares: share.shares,
        })),
        paidFor: expense.paidFor.map((share) => ({
          ledgerParticipantId: mapParticipantId(share.ledgerParticipantId),
          shares: share.shares,
        })),
        items: expense.items.map((item) => ({
          amount: item.amount,
          splitMode: item.splitMode,
          paidFor: item.paidFor.map((share) => ({
            ledgerParticipantId: mapParticipantId(share.ledgerParticipantId),
            shares: share.shares,
          })),
        })),
        itemizedRemainder: expense.itemizedRemainder
          ? {
              splitMode: expense.itemizedRemainder.splitMode,
              allocationMode: expense.itemizedRemainder.allocationMode,
              paidFor: expense.itemizedRemainder.paidFor.map((share) => ({
                ledgerParticipantId: mapParticipantId(
                  share.ledgerParticipantId,
                ),
                shares: share.shares,
              })),
            }
          : null,
      })
      seenSharedIds.add(record.sharedExpenseId)
      seenExpenseIds.add(expense.id)
      continue
    }

    const snapshot = findSharedExpenseFxSnapshot(
      parseSharedExpenseFxSnapshots(record.fxSnapshots),
      groupCurrency,
    )
    if (!snapshot) continue
    const convert = (amount: number): number | null => {
      if (amount === 0) return 0
      return tryConvertSharedExpenseObligationAmount({
        amount,
        from: sharedLedger,
        to: groupCurrency,
        snapshot,
      })
    }
    const convertedAmount = convert(expense.amount)
    if (convertedAmount == null) continue

    const balances = getBalances([toBalanceExpense(expense)])
    const paidByList: Array<{ ledgerParticipantId: string; shares: number }> =
      []
    const paidFor: Array<{ ledgerParticipantId: string; shares: number }> = []
    let convertedAll = true
    for (const [participantId, balance] of Object.entries(balances)) {
      const mappedId = mapParticipantId(participantId)
      if (balance.paid !== 0) {
        const shares = convert(balance.paid)
        if (shares == null) {
          convertedAll = false
          break
        }
        paidByList.push({ ledgerParticipantId: mappedId, shares })
      }
      if (balance.paidFor !== 0) {
        const shares = convert(balance.paidFor)
        if (shares == null) {
          convertedAll = false
          break
        }
        paidFor.push({ ledgerParticipantId: mappedId, shares })
      }
    }
    if (!convertedAll) continue
    reconcileConvertedShares(paidByList, convertedAmount)
    reconcileConvertedShares(paidFor, convertedAmount)
    paidByList.sort((a, b) =>
      a.ledgerParticipantId < b.ledgerParticipantId ? -1 : 1,
    )
    paidFor.sort((a, b) =>
      a.ledgerParticipantId < b.ledgerParticipantId ? -1 : 1,
    )

    const sourceCurrencyCode =
      sharedLedger.currencyCode ?? sharedLedger.currency
    rows.push({
      id: record.sharedExpenseId,
      sharedExpenseId: record.sharedExpenseId,
      expenseId: record.expenseId,
      title: expense.title,
      expenseDate: expense.expenseDate,
      createdAt: expense.createdAt,
      expenseTimeZone: expense.expenseTimeZone,
      categoryId: expense.categoryId,
      amount: convertedAmount,
      splitMode: 'BY_SHARES',
      paidBySplitMode: 'BY_SHARES',
      originalAmount: null,
      originalCurrency: null,
      conversionRate: null,
      conversionSource: null,
      displayOriginalAmount: expense.amount,
      displayOriginalCurrency: sourceCurrencyCode,
      displayConversionRate: snapshot.rate,
      displayConversionSource: snapshot.source,
      paidByList,
      paidFor,
      items: [],
      itemizedRemainder: null,
    })
    seenSharedIds.add(record.sharedExpenseId)
    seenExpenseIds.add(expense.id)
  }

  return rows.sort(compareRows)
}

export function sharedSpendingRowToBalanceExpense(
  row: SharedSpendingGroupRow,
): BalanceExpense {
  return {
    id: row.id,
    amount: row.amount,
    splitMode: row.splitMode,
    paidBySplitMode: row.paidBySplitMode,
    originalAmount: row.originalAmount,
    originalCurrency: row.originalCurrency,
    conversionRate: row.conversionRate,
    conversionSource: row.conversionSource,
    paidByList: row.paidByList.map((share) => ({
      shares: share.shares,
      participant: { id: share.ledgerParticipantId },
    })),
    paidFor: row.paidFor.map((share) => ({
      shares: share.shares,
      participant: { id: share.ledgerParticipantId },
    })),
    items: row.items.map((item) => ({
      amount: item.amount,
      splitMode: item.splitMode,
      paidFor: item.paidFor.map((share) => ({
        participant: share.ledgerParticipantId,
        shares: share.shares,
      })),
    })),
    itemizedRemainder: row.itemizedRemainder
      ? {
          splitMode: row.itemizedRemainder.splitMode,
          allocationMode: row.itemizedRemainder.allocationMode,
          paidFor: row.itemizedRemainder.paidFor.map((share) => ({
            participant: share.ledgerParticipantId,
            shares: share.shares,
          })),
        }
      : null,
  }
}

export function sharedParticipantFallbacks(
  records: ReadonlyArray<SharedSpendingRecord>,
  activeMembers: ReadonlyArray<SharedSpendingActiveMember> = [],
  pendingDisplayByGroupId: PendingPublicDisplayByGroupId = new Map(),
): Map<string, SharedSpendingParticipantFallback> {
  const fallbacks = new Map<string, SharedSpendingParticipantFallback>()
  const groupParticipantByAccount = new Map<string, string>()
  for (const member of activeMembers) {
    if (member.groupLedgerParticipantId) {
      groupParticipantByAccount.set(
        member.accountId,
        member.groupLedgerParticipantId,
      )
    }
  }
  for (const record of records) {
    for (const participant of record.participants) {
      const account = participant.account ?? null
      const name = isPendingSharedParticipant(participant)
        ? resolvePendingPublicName(
            pendingDisplayByGroupId,
            participant.pendingFriendGroupId,
            participant.ledgerParticipant?.displayName,
            account?.name,
          )
        : (account?.name ?? participant.ledgerParticipant?.displayName ?? '')
      const fallback: SharedSpendingParticipantFallback = {
        name,
        removed: participant.removedAt != null,
        account: account
          ? {
              id: account.id,
              name: account.name,
              image: account.image ?? null,
            }
          : null,
      }
      const existing = fallbacks.get(participant.ledgerParticipantId)
      if (!existing?.name) {
        fallbacks.set(participant.ledgerParticipantId, fallback)
      }
      const groupParticipantId = participant.accountId
        ? groupParticipantByAccount.get(participant.accountId)
        : undefined
      if (groupParticipantId) {
        const groupExisting = fallbacks.get(groupParticipantId)
        if (!groupExisting?.name) {
          fallbacks.set(groupParticipantId, fallback)
        }
      }
    }
  }
  return fallbacks
}
