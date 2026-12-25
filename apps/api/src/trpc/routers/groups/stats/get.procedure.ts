import { z } from 'zod'

import { prisma } from '@spliit/db'
import {
  getTotalActiveUserPaidFor,
  getTotalActiveUserShare,
  getTotalGroupSpending,
  type BalanceExpense,
  type TotalsExpense,
} from '@spliit/domain'

import { getGroupBalanceExpenses } from '../../../../lib/api'
import { narrowCategoryId } from '../../../../lib/api/expenses/helpers'
import { toBalanceExpense } from '../../../../lib/api/selects/balance-expense'
import {
  participantDisplayNameSelect,
  type ParticipantDisplayName,
} from '../../../../lib/api/selects/participant-display-name'
import {
  collectPendingFriendGroupIds,
  isPendingSharedParticipant,
  loadPendingPublicDisplays,
} from '../../../../lib/api/shared-expenses/pending-public-display'
import { redactViewerDisplayName } from '../../../../lib/group-view'
import {
  PENDING_INVITEE_FALLBACK_LABEL,
  resolveParticipantDisplayName,
} from '../../../../lib/invitations'
import {
  loadSharedSpendingForGroup,
  mapSharedSpendingToGroupExpenses,
  sharedParticipantFallbacks,
  sharedSpendingRowToBalanceExpense,
} from '../../../../lib/report/shared-spending'
import {
  groupAccessFields,
  scopedGroupReadProcedure,
  groupViewerArgs,
  loadGroupViewer,
} from '../../../init'
import { getStatsOutputSchema } from '../../../outputs/stats'
import {
  buildGroupStatsDashboard,
  statsPeriods,
  type StatsExpense,
} from './dashboard'

/**
 * The new "active user" is the signed-in account. We resolve it from the
 * server-side membership/ledger participant mapping so the totals no longer
 * depend on the browser's localStorage active-participant selection. For
 * pending invitees (PENDING GroupInvitation, no membership yet), there is no
 * `activeParticipantId` and the per-user totals are 0 — the FE surfaces the
 * Accept/Decline banner in that case.
 */
export const getGroupStatsProcedure = scopedGroupReadProcedure(
  'spliit:groups:read',
)
  .input(
    z.object({
      groupId: z.string().min(1),
      period: z.enum(statsPeriods).default('LATEST_ACTIVITY'),
      customRange: z
        .object({
          from: z.coerce.date(),
          to: z.coerce.date(),
        })
        .refine((range) => range.from <= range.to, {
          message: 'Custom range must end after it starts',
        })
        .describe('Required when period is CUSTOM. Inclusive date range.')
        .optional(),
      ...groupAccessFields,
    }),
  )
  .output(getStatsOutputSchema)
  .query(async ({ input, ctx }) => {
    const { period, customRange } = input
    const { group, member, ledger, viewer } = await loadGroupViewer(
      groupViewerArgs(input, ctx),
    )

    const activeParticipantId = member?.ledgerParticipant?.id ?? null
    const viewerAccountId =
      viewer.kind === 'ACTIVE' ? (member?.accountId ?? null) : null
    const ledgerCurrency = {
      currency: ledger.currency,
      currencyCode: ledger.currencyCode ?? null,
    }

    const [rows, sharedSpending] = await Promise.all([
      getGroupBalanceExpenses(group.id, ledger.id),
      viewerAccountId
        ? loadSharedSpendingForGroup({
            groupId: group.id,
            groupType: group.groupType,
            ledger: ledgerCurrency,
            viewerAccountId,
            client: prisma,
          })
        : Promise.resolve({ activeMembers: [], records: [] }),
    ])
    const sharedRows = mapSharedSpendingToGroupExpenses({
      records: sharedSpending.records,
      activeMembers: sharedSpending.activeMembers,
      groupLedger: ledgerCurrency,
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

    const sharedExpenses: TotalsExpense[] = sharedRows.map((row) => ({
      ...sharedSpendingRowToBalanceExpense(row),
      expenseDate: row.expenseDate,
    }))
    const expenses: TotalsExpense[] = [
      ...rows.map((row) => ({
        ...toBalanceExpense(row),
        expenseDate: row.expenseDate,
      })),
      ...sharedExpenses,
    ]

    const totalGroupSpendings = getTotalGroupSpending(expenses)
    const totalParticipantSpendings = getTotalActiveUserPaidFor(
      activeParticipantId,
      expenses,
    )
    const totalParticipantShare = getTotalActiveUserShare(
      activeParticipantId,
      expenses,
    )

    // The lean `BalanceExpense` shape only carries `participant.id`; the
    // dashboard needs `name` + `account` for the participant breakdown UI.
    // Resolve them in a single follow-up `ledgerParticipant.findMany` so the
    // lean main query stays cheap.
    const participantIds = Array.from(
      new Set([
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
        ...sharedRows.flatMap((row) => [
          ...row.paidByList.map((share) => share.ledgerParticipantId),
          ...row.paidFor.map((share) => share.ledgerParticipantId),
          ...row.items.flatMap((item) =>
            item.paidFor.map((share) => share.ledgerParticipantId),
          ),
          ...(row.itemizedRemainder?.paidFor.map(
            (share) => share.ledgerParticipantId,
          ) ?? []),
        ]),
      ]),
    )
    const participants =
      participantIds.length === 0
        ? ([] as ParticipantDisplayName[])
        : await prisma.ledgerParticipant.findMany({
            where: { id: { in: participantIds } },
            select: participantDisplayNameSelect(),
          })
    const participantDisplay = new Map<string, ParticipantDisplayName>(
      participants.map((participant) => [participant.id, participant]),
    )
    const enrichParticipant = (
      id: string,
    ): {
      id: string
      name?: string
      account?: { id: string; name: string; image: string | null } | null
    } => {
      const participant = participantDisplay.get(id)
      const fallback = sharedFallbacks.get(id)
      if (!participant) {
        if (!fallback) return { id }
        const account = fallback.account
        return {
          id,
          name:
            viewer.kind === 'ACTIVE'
              ? fallback.name
              : redactViewerDisplayName(fallback.name),
          account: account
            ? {
                id: viewer.kind === 'ACTIVE' ? account.id : `public_${id}`,
                name:
                  viewer.kind === 'ACTIVE'
                    ? account.name
                    : redactViewerDisplayName(account.name),
                image: account.image,
              }
            : null,
        }
      }
      const resolvedName = resolveParticipantDisplayName(participant)
      const fallbackName = fallback
        ? viewer.kind === 'ACTIVE'
          ? fallback.name
          : redactViewerDisplayName(fallback.name)
        : ''
      const name = pendingSharedParticipantIds.has(participant.id)
        ? fallbackName || PENDING_INVITEE_FALLBACK_LABEL
        : resolvedName || fallbackName || ''
      const account =
        participant.groupMember?.account ?? fallback?.account ?? null
      return {
        id: participant.id,
        name: viewer.kind === 'ACTIVE' ? name : redactViewerDisplayName(name),
        account: account
          ? {
              id:
                viewer.kind === 'ACTIVE'
                  ? account.id
                  : `public_${participant.id}`,
              name:
                viewer.kind === 'ACTIVE'
                  ? account.name
                  : redactViewerDisplayName(account.name),
              image: account.image,
            }
          : null,
      }
    }

    const toDashboardExpense = (
      balanceExpense: BalanceExpense,
      row: {
        expenseDate: Date
        expenseTimeZone: string
        categoryId: string
        paidByList: Array<{ shares: number; ledgerParticipantId: string }>
        paidFor: Array<{ shares: number; ledgerParticipantId: string }>
      },
    ): StatsExpense => ({
      ...balanceExpense,
      expenseDate: new Date(row.expenseDate),
      expenseTimeZone: row.expenseTimeZone,
      categoryId: narrowCategoryId(row.categoryId),
      paidByList: row.paidByList.map((share) => ({
        shares: share.shares,
        participant: enrichParticipant(share.ledgerParticipantId),
      })),
      paidFor: row.paidFor.map((share) => ({
        shares: share.shares,
        participant: enrichParticipant(share.ledgerParticipantId),
      })),
    })

    const dashboardExpenses: StatsExpense[] = [
      ...rows.map((row) => toDashboardExpense(toBalanceExpense(row), row)),
      ...sharedRows.map((row) =>
        toDashboardExpense(sharedSpendingRowToBalanceExpense(row), row),
      ),
    ]

    return {
      totalGroupSpendings,
      totalParticipantSpendings,
      totalParticipantShare,
      activeParticipantId,
      dashboard: buildGroupStatsDashboard(
        dashboardExpenses,
        period,
        customRange,
      ),
    }
  })
