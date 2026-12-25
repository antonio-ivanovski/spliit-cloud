import type { Prisma } from '@spliit/db'
import { prisma } from '@spliit/db'
import { getCurrency, type BalanceExpense } from '@spliit/domain'

import { balanceExpenseSelect } from '../api/selects/balance-expense'
import { participantDisplayNameSelect } from '../api/selects/participant-display-name'
import { getFriendLedgerSharedBalanceExpenses } from '../api/shared-expenses/balances'
import {
  collectPendingFriendGroupIds,
  isPendingSharedParticipant,
  loadPendingPublicDisplays,
} from '../api/shared-expenses/pending-public-display'
import {
  PENDING_INVITEE_FALLBACK_LABEL,
  resolveParticipantDisplayName,
} from '../invitations/display'
import { endOfReportDay, formatIsoDate } from './dates'
import type { ReportExpenseRow, ReportParticipant } from './model'
import {
  loadSharedSpendingForGroup,
  mapSharedSpendingToGroupExpenses,
  sharedParticipantFallbacks,
} from './shared-spending'

export const reportExpenseSelect = {
  ...balanceExpenseSelect,
  title: true,
  expenseDate: true,
  createdAt: true,
  categoryId: true,
} satisfies Prisma.ExpenseSelect

export type ReportExpenseRowRow = Prisma.ExpenseGetPayload<{
  select: typeof reportExpenseSelect
}>

export type ReportGroupLedger = {
  groupName: string
  currencyCode: string
  currencySymbol: string
  currencyDecimalDigits: number
  ledgerId: string
}

export type ExpenseReportData = {
  group: ReportGroupLedger
  from: string
  to: string
  rows: ReportExpenseRow[]
  sharedExpenses?: ReportExpenseRow[]
  participants: ReportParticipant[]
  balanceAdjustments: BalanceExpense[]
}

function mapReportRow(row: ReportExpenseRowRow): ReportExpenseRow {
  return {
    id: row.id,
    amount: row.amount,
    expenseDate: row.expenseDate,
    createdAt: row.createdAt,
    categoryId: row.categoryId,
    title: row.title,
    splitMode: row.splitMode,
    paidBySplitMode: row.paidBySplitMode,
    originalAmount: row.originalAmount,
    originalCurrency: row.originalCurrency,
    conversionRate: row.conversionRate,
    conversionSource: row.conversionSource,
    paidByList: row.paidByList.map((share) => ({
      ledgerParticipantId: share.ledgerParticipantId,
      shares: share.shares,
    })),
    paidFor: row.paidFor.map((share) => ({
      ledgerParticipantId: share.ledgerParticipantId,
      shares: share.shares,
    })),
    items: row.items.map((item) => ({
      amount: item.amount,
      splitMode: item.splitMode,
      paidFor: item.paidFor.map((share) => ({
        ledgerParticipantId: share.ledgerParticipantId,
        shares: share.shares,
      })),
    })),
    itemizedRemainder: row.itemizedRemainder
      ? {
          splitMode: row.itemizedRemainder.splitMode,
          allocationMode: row.itemizedRemainder.allocationMode,
          paidFor: row.itemizedRemainder.paidFor.map((share) => ({
            ledgerParticipantId: share.ledgerParticipantId,
            shares: share.shares,
          })),
        }
      : null,
  }
}

/**
 * Load a group's ledger through end of `to` plus the participants that need to
 * appear on the report (active member participants and every participant
 * referenced by the loaded rows, including soft-removed ones).
 */
export async function loadExpenseReportData(options: {
  groupId: string
  /** Inclusive `from` (UTC midnight). */
  from: Date
  /** Inclusive `to` (UTC midnight). */
  to: Date
  /** Active viewer account; shared spending is scoped to its participation. */
  viewerAccountId?: string | null
}): Promise<ExpenseReportData | null> {
  const { groupId, from, to } = options
  const group = await prisma.group.findUnique({
    where: { id: groupId },
    include: {
      ledger: {
        select: { id: true, currency: true, currencyCode: true },
      },
      members: {
        where: { status: 'ACTIVE' },
        select: {
          accountId: true,
          ledgerParticipant: { select: { id: true } },
        },
      },
    },
  })

  if (!group || !group.ledger || !group.ledgerId) return null
  const groupType = group.groupType
  const activeMembers =
    group.members.length > 0
      ? group.members.map((member) => ({
          accountId: member.accountId,
          groupLedgerParticipantId: member.ledgerParticipant?.id ?? null,
        }))
      : (group.friendPairKey ?? '')
          .split(':')
          .filter((accountId) => accountId.length > 0)
          .map((accountId) => ({
            accountId,
            groupLedgerParticipantId: null,
          }))

  const currency = getCurrency(
    group.ledger.currencyCode ?? group.ledger.currency,
  )
  const ledger = {
    id: group.ledgerId,
    currencyCode: group.ledger.currencyCode ?? group.ledger.currency,
    symbol: currency?.symbol ?? '',
    decimalDigits: currency?.decimal_digits ?? 2,
  }

  const sharedViewerAccountId =
    options.viewerAccountId ??
    activeMembers.find((member) => member.groupLedgerParticipantId != null)
      ?.accountId ??
    activeMembers[0]?.accountId ??
    null
  const [rows, balanceAdjustments, sharedSpending] = await Promise.all([
    prisma.expense.findMany({
      select: reportExpenseSelect,
      where: {
        ledgerId: group.ledgerId,
        expenseDate: { lte: endOfReportDay(to) },
      },
      orderBy: [{ expenseDate: 'asc' }, { createdAt: 'asc' }],
    }),
    getFriendLedgerSharedBalanceExpenses(groupId, group.ledgerId, prisma, {
      asOf: endOfReportDay(to),
    }),
    sharedViewerAccountId
      ? loadSharedSpendingForGroup({
          groupId: group.id,
          groupType,
          ledger: group.ledger,
          viewerAccountId: sharedViewerAccountId,
          activeMembers,
          client: prisma,
          asOf: endOfReportDay(to),
        })
      : Promise.resolve({ activeMembers, records: [] }),
  ])

  const sharedExpenses = mapSharedSpendingToGroupExpenses({
    records: sharedSpending.records,
    activeMembers: sharedSpending.activeMembers,
    groupLedger: {
      currency: group.ledger.currency,
      currencyCode: group.ledger.currencyCode ?? null,
    },
    excludeExpenseIds: new Set(rows.map((row) => row.id)),
  })
  const pendingDisplayByGroupId = await loadPendingPublicDisplays(
    prisma,
    collectPendingFriendGroupIds(
      sharedSpending.records.flatMap((record) => record.participants),
    ),
  )
  const sharedFallbacks = sharedParticipantFallbacks(
    sharedSpending.records,
    sharedSpending.activeMembers,
    pendingDisplayByGroupId,
  )
  const pendingSharedParticipantIds = new Set(
    sharedSpending.records.flatMap((record) =>
      record.participants
        .filter(isPendingSharedParticipant)
        .map((participant) => participant.ledgerParticipantId),
    ),
  )

  const memberParticipantIds = activeMembers.flatMap((member) =>
    member.groupLedgerParticipantId ? [member.groupLedgerParticipantId] : [],
  )
  const referencedIds = new Set<string>([
    ...memberParticipantIds,
    ...rows.flatMap((row) => [
      ...row.paidByList.map((share) => share.ledgerParticipantId),
      ...row.paidFor.map((share) => share.ledgerParticipantId),
      ...row.items.flatMap((item) =>
        item.paidFor.map((share) => share.ledgerParticipantId),
      ),
      ...(row.itemizedRemainder?.paidFor.map(
        (share) => share.ledgerParticipantId,
      ) ?? []),
    ]),
    ...sharedExpenses.flatMap((row) => [
      ...row.paidByList.map((share) => share.ledgerParticipantId),
      ...row.paidFor.map((share) => share.ledgerParticipantId),
      ...row.items.flatMap((item) =>
        item.paidFor.map((share) => share.ledgerParticipantId),
      ),
      ...(row.itemizedRemainder?.paidFor.map(
        (share) => share.ledgerParticipantId,
      ) ?? []),
    ]),
  ])
  const participantRows =
    referencedIds.size === 0
      ? []
      : await prisma.ledgerParticipant.findMany({
          where: { id: { in: Array.from(referencedIds) } },
          select: participantDisplayNameSelect(),
        })

  const participantRowsById = new Map(
    participantRows.map((participant) => [participant.id, participant]),
  )
  const participants: ReportParticipant[] = participantRows.map(
    (participant) => {
      const fallback = sharedFallbacks.get(participant.id)
      const resolved = resolveParticipantDisplayName(participant)
      const name = pendingSharedParticipantIds.has(participant.id)
        ? fallback?.name || PENDING_INVITEE_FALLBACK_LABEL
        : resolved || fallback?.name || ''
      return {
        id: participant.id,
        name,
        removed: participant.removedAt != null || (fallback?.removed ?? false),
      }
    },
  )
  for (const id of referencedIds) {
    if (participantRowsById.has(id)) continue
    const fallback = sharedFallbacks.get(id)
    if (!fallback) continue
    participants.push({
      id,
      name: fallback.name,
      removed: fallback.removed,
    })
  }

  return {
    group: {
      groupName: group.name,
      currencyCode: ledger.currencyCode,
      currencySymbol: ledger.symbol,
      currencyDecimalDigits: ledger.decimalDigits,
      ledgerId: group.ledgerId,
    },
    from: formatIsoDate(from),
    to: formatIsoDate(to),
    rows: rows.map(mapReportRow),
    sharedExpenses,
    participants,
    balanceAdjustments,
  }
}
