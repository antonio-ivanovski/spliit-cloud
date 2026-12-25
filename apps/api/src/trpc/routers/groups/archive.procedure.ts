import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import { GroupType, prisma } from '@spliit/db'

import {
  buildGroupActivityData,
  logActivity,
  planNotificationForActivity,
} from '../../../lib/api/activities'
import {
  createSettlementExpensesForArchive,
  getGroupBalances,
  hasUnsettledBalances,
} from '../../../lib/api/balances'
import { getApiBoss } from '../../../lib/api/boss'
import { loadFriendLedgerLifecycleState } from '../../../lib/api/friend-ledger-lifecycle'
import { resumeRecurringExpenseSeries } from '../../../lib/api/recurrence-series'
import { SPLIIT_SCOPES } from '../../../lib/auth/scopes'
import { assertGroupNotPendingDeletion } from '../../../lib/group-write-lock'
import { planSettlementWebhookBatch } from '../../../lib/webhooks/planner'
import {
  apiProcedure,
  assertOAuthScope,
  loadGroupWriteContext,
} from '../../init'
import { archiveGroupOutputSchema } from '../../outputs/groups'

/**
 * Set or clear the group-level `archived` flag. ADMIN only. Affects every
 * member of the group; the UI uses this to show the "Archived" section in
 * everyone's group list and to block new expenses.
 *
 * When archiving (`archived = true`) and the group has unsettled balances, the
 * mutation throws `FAILED_PRECONDITION` unless the caller passes `force: true`,
 * in which case it auto-creates one settlement expense per non-zero leg (inside
 * the same transaction as the archive flip) so the new `Group.archived = true`
 * state matches a zeroed-out ledger. OAuth callers using `force` therefore also
 * need `spliit:expenses:manage` when settlement expenses are required.
 *
 * FRIEND ledgers with canonical shared-expense history can be archived only
 * after their native and derived shared balances are settled. They are never
 * force-settled into native settlement rows: synthetic shared obligations do
 * not belong in the pair ledger as fabricated transfers.
 */
export const archiveGroupProcedure = apiProcedure('spliit:groups:delete', {
  conditionalScopes: [
    {
      scope: SPLIIT_SCOPES.expensesManage,
      when: 'force-archiving a group with unsettled balances creates settlement expenses',
    },
  ],
})
  .input(
    z.object({
      groupId: z.string().min(1),
      archived: z.boolean(),
      force: z
        .boolean()
        .optional()
        .describe('Archive even when the group has non-zero balances.'),
    }),
  )
  .output(archiveGroupOutputSchema)
  .mutation(async ({ input: { groupId, archived, force = false }, ctx }) => {
    const { member } = await loadGroupWriteContext({
      groupId,
      accountId: ctx.auth.user.id,
    })
    if (member.role !== 'ADMIN') {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only admins can archive a group',
      })
    }
    // Every archive decision is made while holding the group row lock. The
    // materializer follows the same Group -> RecurringExpenseSeries order,
    // so a due occurrence cannot be created between the balance precheck and
    // pausing the series.
    const boss = await getApiBoss()
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Group" WHERE "id" = ${groupId} FOR UPDATE`
      const lockedGroup = await tx.group.findUnique({
        where: { id: groupId },
        select: {
          id: true,
          name: true,
          ledgerId: true,
          archived: true,
          scheduledDeletionAt: true,
          groupType: true,
          friendPairKey: true,
        },
      })
      if (!lockedGroup) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Group not found' })
      }
      assertGroupNotPendingDeletion(lockedGroup)

      const wasAlreadyArchived = lockedGroup.archived
      const willArchive = archived && !wasAlreadyArchived
      const willUnarchive = !archived && wasAlreadyArchived
      const isFriendLedger = lockedGroup.groupType === GroupType.FRIEND

      if (isFriendLedger) {
        // Preserve the historical rejection for ordinary friend ledgers while
        // allowing settled shared-history ledgers to be archived/reused.
        if (!willArchive && !willUnarchive && !wasAlreadyArchived) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'friendLedgerNotArchivable',
          })
        }
        if (willArchive) {
          const lifecycle = await loadFriendLedgerLifecycleState(tx, {
            id: lockedGroup.id,
            groupType: lockedGroup.groupType,
            ledgerId: lockedGroup.ledgerId,
            friendPairKey: lockedGroup.friendPairKey,
          })
          if (!lifecycle.hasSharedHistory) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'friendLedgerNotArchivable',
            })
          }
          if (!lifecycle.isSettled) {
            // Never fabricate settlement rows from derived shared projections.
            // Force-archiving still requires a genuinely settled ledger.
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message:
                'Friend ledger has unsettled shared balances. Settle them before archiving.',
            })
          }
        }
      }

      if (!isFriendLedger && willArchive && !force) {
        const balances = await getGroupBalances(groupId)
        if (hasUnsettledBalances(balances)) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'Group has unsettled balances. Settle or force-archive to continue.',
          })
        }
      }

      let settlementActivities: Awaited<
        ReturnType<typeof createSettlementExpensesForArchive>
      >['activities'] = []
      if (!isFriendLedger && willArchive && force) {
        const balances = await getGroupBalances(groupId)
        if (hasUnsettledBalances(balances)) {
          // Force-archive materializes settlement expenses. A group-delete
          // grant alone must not silently gain expense-write authority.
          assertOAuthScope(ctx.auth, SPLIIT_SCOPES.expensesManage)
          const settled = await createSettlementExpensesForArchive(
            groupId,
            { accountId: ctx.auth.user.id },
            tx,
          )
          settlementActivities = settled.activities
        }
      }

      if (willArchive) {
        await tx.recurringExpenseSeries.updateMany({
          where: { ledgerId: lockedGroup.ledgerId, status: 'ACTIVE' },
          data: {
            status: 'PAUSED',
            version: { increment: 1 },
            templateVersion: { increment: 1 },
          },
        })
      }
      const updated = await tx.group.update({
        where: { id: groupId },
        data: { archived },
        select: { id: true, name: true, archived: true },
      })
      const activity =
        willArchive || willUnarchive
          ? await logActivity(
              groupId,
              {
                type: willArchive ? 'GROUP_ARCHIVED' : 'GROUP_UNARCHIVED',
                actor: { type: 'ACCOUNT', id: ctx.auth.user.id },
                subject: { type: 'GROUP', id: groupId },
                data: buildGroupActivityData({ summary: updated.name }),
              },
              tx,
            )
          : null
      if (activity) {
        await planNotificationForActivity(tx, activity, {}, { boss })
      }
      await Promise.all(
        settlementActivities.map((settlementActivity) =>
          planNotificationForActivity(
            tx,
            settlementActivity.activity,
            {},
            {
              boss,
              skipWebhook: true,
            },
          ),
        ),
      )
      await planSettlementWebhookBatch({
        tx,
        boss,
        groupId,
        actorAccountId: ctx.auth.user.id,
        source: 'force-archive-settlement',
        settlements: settlementActivities,
      })
      return {
        group: updated,
        activity,
        settlementActivities,
        willArchive,
        willUnarchive,
      }
    })

    if (result.willUnarchive) await resumeRecurringExpenseSeries(groupId)

    return {
      group: { id: result.group.id, archived: result.group.archived },
    }
  })
