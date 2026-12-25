import { z } from 'zod'

import { prisma } from '@spliit/db'

import { formatIsoDate, todayInTimeZone } from '../../../../lib/report/dates'
import { loadSharedSpendingForGroup } from '../../../../lib/report/shared-spending'
import { loadGroupMutationContext, protectedProcedure } from '../../../init'

/**
 * Default date bounds for the PDF report dialog: earliest ledger entry through
 * today. Empty groups default both bounds to today.
 */
export const groupReportsBoundsProcedure = protectedProcedure
  .input(
    z.object({
      groupId: z.string().min(1),
      timeZone: z.string().min(1).max(100).optional(),
    }),
  )
  .query(async ({ input: { groupId, timeZone }, ctx }) => {
    const { group, ledger, member } = await loadGroupMutationContext({
      groupId,
      accountId: ctx.auth.user.id,
    })

    const pairAccounts = (group.friendPairKey ?? '')
      .split(':')
      .filter((accountId) => accountId.length > 0)
    const activeMembers =
      pairAccounts.length === 2
        ? pairAccounts.map((accountId) => ({
            accountId,
            groupLedgerParticipantId:
              accountId === member.accountId
                ? (member.ledgerParticipant?.id ?? null)
                : null,
          }))
        : undefined
    const [earliestRow, sharedSpending] = await Promise.all([
      prisma.expense.findFirst({
        where: { ledgerId: ledger.id },
        orderBy: { expenseDate: 'asc' },
        select: { expenseDate: true },
      }),
      loadSharedSpendingForGroup({
        groupId: group.id,
        groupType: group.groupType,
        ledger: group.ledger,
        viewerAccountId: member.accountId,
        activeMembers,
        client: prisma,
      }),
    ])
    const earliestShared = sharedSpending.records[0]?.expense.expenseDate
    const earliestDate =
      earliestRow && earliestShared
        ? earliestRow.expenseDate.getTime() <= earliestShared.getTime()
          ? earliestRow.expenseDate
          : earliestShared
        : (earliestRow?.expenseDate ?? earliestShared)

    const today = todayInTimeZone(timeZone)
    return {
      from: earliestDate ? formatIsoDate(earliestDate) : formatIsoDate(today),
      to: formatIsoDate(today),
    }
  })
