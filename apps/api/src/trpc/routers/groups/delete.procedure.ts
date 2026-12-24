import { TRPCError } from '@trpc/server'
import { z } from 'zod'

import {
  cancelGroupDeletion,
  scheduleGroupDeletion,
} from '../../../lib/api/group-deletion'
import { apiProcedure } from '../../init'
import {
  cancelGroupDeletionOutputSchema,
  deleteGroupOutputSchema,
} from '../../outputs/groups'

async function runDeletionMutation<T>(
  run: () => Promise<T>,
  fallbackMessage: string,
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof TRPCError) throw error
    // Unexpected database failures should not expose SQL/driver details.
    console.error(
      '[groups.deletion] unexpected failure:',
      error instanceof Error ? error.name : 'unknown error',
    )
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: fallbackMessage,
    })
  }
}

/**
 * Schedule permanent deletion of a group, its ledger, expenses, invitations,
 * and attached S3 documents seven days from now. ADMIN-only for both regular
 * groups and two-person friend ledgers; no balance gate. Until the deadline the
 * group remains readable but read-only and any admin can cancel.
 *
 * Archived groups are rejected: there is nothing left to delete and the setting
 * already shows the group as read-only. Repeating the call is idempotent and
 * returns the existing deadline without extending the grace period.
 */
export const deleteGroupProcedure = apiProcedure('spliit:groups:delete')
  .input(
    z.object({
      groupId: z.string().min(1),
    }),
  )
  .output(deleteGroupOutputSchema)
  .mutation(({ input: { groupId }, ctx }) =>
    runDeletionMutation(
      () =>
        scheduleGroupDeletion({
          groupId,
          actorAccountId: ctx.auth.user.id,
        }),
      'Unable to delete the group',
    ),
  )

/**
 * Cancel a scheduled group deletion before its deadline. ADMIN-only for active
 * members of an unarchived group. Idempotent when nothing is scheduled, and
 * refused once the deadline has passed (finalization wins).
 */
export const cancelGroupDeletionProcedure = apiProcedure('spliit:groups:delete')
  .input(
    z.object({
      groupId: z.string().min(1),
    }),
  )
  .output(cancelGroupDeletionOutputSchema)
  .mutation(({ input: { groupId }, ctx }) =>
    runDeletionMutation(
      () =>
        cancelGroupDeletion({
          groupId,
          actorAccountId: ctx.auth.user.id,
        }),
      'Unable to cancel group deletion',
    ),
  )
