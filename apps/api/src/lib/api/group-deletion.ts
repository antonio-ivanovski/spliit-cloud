import { TRPCError } from '@trpc/server'

import {
  GroupMemberStatus,
  GroupRole,
  GroupType,
  prisma,
  type Prisma,
} from '@spliit/db'
import {
  JOB_NAMES,
  bossTransactionDb,
  sendJob,
  type SpliitBoss,
} from '@spliit/jobs'

import { deleteS3Object } from '../../routes/upload'
import { planGroupDeletionNotifications } from '../notifications/group-deletion'
import {
  FixedWindowLimiter,
  logRateLimitExceeded,
  type RateLimitReservation,
} from '../rate-limit'
import {
  hasEligibleWebhookEndpoints,
  planExpenseBatchWebhook,
} from '../webhooks/planner'
import { loadExpenseSnapshotsChunked } from '../webhooks/snapshot'
import { getApiBoss } from './boss'
import { assertFriendLedgerDeletionAllowed } from './friend-ledger-lifecycle'

/** Grace period between scheduling group deletion and permanent removal. */
export const GROUP_DELETION_GRACE_MS = 7 * 24 * 60 * 60 * 1000

/** Maximum groups one sweep attempts; the worker runs every five minutes. */
const GROUP_DELETION_SWEEP_BATCH_SIZE = 100

/** Large groups can exceed the default interactive-transaction budget. */
const GROUP_DELETION_TX_OPTIONS = { maxWait: 30_000, timeout: 120_000 }

const groupDeletionScheduleLimiter = new FixedWindowLimiter({
  limit: 3,
  windowMs: 60 * 60 * 1000,
})

async function lockGroup(tx: Prisma.TransactionClient, groupId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Group" WHERE "id" = ${groupId} FOR UPDATE`
}

async function loadLockedGroupForMutation(args: {
  tx: Prisma.TransactionClient
  groupId: string
  actorAccountId: string
  action: 'delete' | 'cancel'
}) {
  const { tx, groupId, actorAccountId, action } = args
  await lockGroup(tx, groupId)
  const group = await tx.group.findUnique({
    where: { id: groupId },
    select: {
      id: true,
      archived: true,
      ledgerId: true,
      friendPairKey: true,
      scheduledDeletionAt: true,
      deletionRequestedAt: true,
      deletionRequestedById: true,
      groupType: true,
    },
  })
  if (!group) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Group not found' })
  }
  const member = await tx.groupMember.findUnique({
    where: { groupId_accountId: { groupId, accountId: actorAccountId } },
    select: { role: true, status: true },
  })
  if (!member || member.status !== GroupMemberStatus.ACTIVE) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You are not an active member of this group',
    })
  }
  if (member.role !== GroupRole.ADMIN) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message:
        action === 'delete'
          ? 'Only admins can delete a group'
          : 'Only admins can cancel group deletion',
    })
  }
  if (group.archived && !group.scheduledDeletionAt) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'This group is already archived',
    })
  }
  return group
}

/**
 * Schedule permanent group deletion after a seven-day grace period. The group
 * stays readable and becomes read-only until the deadline; repeating the call
 * returns the existing deadline without extending it or re-notifying members.
 */
export async function scheduleGroupDeletion(opts: {
  groupId: string
  actorAccountId: string
  now?: Date
}): Promise<{ scheduledDeletionAt: Date }> {
  const { groupId, actorAccountId } = opts
  const reservation: { current?: RateLimitReservation } = {}

  try {
    return await prisma.$transaction(async (tx) => {
      const group = await loadLockedGroupForMutation({
        tx,
        groupId,
        actorAccountId,
        action: 'delete',
      })
      const lifecycle = await assertFriendLedgerDeletionAllowed({
        client: tx,
        group: {
          id: group.id,
          groupType: group.groupType,
          ledgerId: group.ledgerId,
          friendPairKey: group.friendPairKey,
        },
      })
      const archiveIntent = lifecycle.archiveOnFinalize
      if (group.scheduledDeletionAt) {
        if (archiveIntent && !group.archived) {
          // Persist archive intent for schedules created before this marker
          // existed, without re-notifying or extending the deadline.
          await tx.group.update({
            where: { id: groupId },
            data: { archived: true },
          })
        }
        return { scheduledDeletionAt: group.scheduledDeletionAt }
      }

      // Limit only new schedules (repeated reads of an existing deadline and
      // cancellations are exempt) so an actor cannot spam notice emails.
      const limitKey = `${groupId}:${actorAccountId}`
      const decision = groupDeletionScheduleLimiter.reserve(limitKey)
      reservation.current = decision
      if (!decision.allowed) {
        logRateLimitExceeded({
          policy: 'group-deletion-schedule',
          identity: limitKey,
          retryAfterSeconds: decision.retryAfterSeconds,
        })
        throw new TRPCError({
          code: 'TOO_MANY_REQUESTS',
          message: 'Too many group deletion requests; try again later',
        })
      }

      // Start the grace period when the lock is held, not while waiting for it.
      const now = opts.now ?? new Date()
      const scheduledDeletionAt = new Date(
        now.getTime() + GROUP_DELETION_GRACE_MS,
      )
      await tx.group.update({
        where: { id: groupId },
        data: {
          // A FRIEND ledger with settled shared history will be archived, not
          // hard-deleted. Record that intent in `archived` for the whole grace
          // period so deleting the last shared expense mid-grace cannot turn
          // the pending archival into an irreversible deletion.
          ...(archiveIntent ? { archived: true } : {}),
          deletionRequestedAt: now,
          deletionRequestedById: actorAccountId,
          scheduledDeletionAt,
        },
      })
      await planGroupDeletionNotifications(tx, {
        groupId,
        actorAccountId,
        event: 'scheduled',
        scheduledDeletionAt,
        ...(archiveIntent ? { archive: true } : {}),
      })
      return { scheduledDeletionAt }
    }, GROUP_DELETION_TX_OPTIONS)
  } catch (error) {
    // Rolled-back or failed transactions must not consume the schedule quota.
    reservation.current?.refund()
    throw error
  }
}

/**
 * Cancel a scheduled group deletion before its deadline. Repeating the call
 * after cancellation is a no-op; once the deadline has passed the group can no
 * longer be rescued by cancel and finalization wins.
 */
export async function cancelGroupDeletion(opts: {
  groupId: string
  actorAccountId: string
  now?: Date
}): Promise<{ cancelled: true }> {
  const { groupId, actorAccountId } = opts

  return prisma.$transaction(async (tx) => {
    const group = await loadLockedGroupForMutation({
      tx,
      groupId,
      actorAccountId,
      action: 'cancel',
    })
    const scheduledDeletionAt = group.scheduledDeletionAt
    if (!scheduledDeletionAt) {
      // Idempotent cancel: also clear any stray request metadata from an
      // interrupted earlier flow without emitting a duplicate notification.
      if (group.deletionRequestedAt || group.deletionRequestedById) {
        await tx.group.update({
          where: { id: groupId },
          data: { deletionRequestedAt: null, deletionRequestedById: null },
        })
      }
      return { cancelled: true as const }
    }
    const archiveIntent = group.groupType === GroupType.FRIEND && group.archived
    const now = opts.now ?? new Date()
    if (scheduledDeletionAt.getTime() <= now.getTime()) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'The deletion deadline has passed and can no longer be cancelled',
      })
    }

    await tx.group.update({
      where: { id: groupId },
      data: {
        ...(archiveIntent ? { archived: false } : {}),
        deletionRequestedAt: null,
        deletionRequestedById: null,
        scheduledDeletionAt: null,
      },
    })
    await planGroupDeletionNotifications(tx, {
      groupId,
      actorAccountId,
      event: 'cancelled',
      scheduledDeletionAt,
      ...(archiveIntent ? { archive: true } : {}),
    })
    return { cancelled: true as const }
  }, GROUP_DELETION_TX_OPTIONS)
}

type FinalizeGroupDeletionResult =
  | { status: 'deleted'; directDocumentUrls: string[] }
  | { status: 'archived' }
  | { status: 'not-found' }
  | { status: 'not-scheduled' }
  | { status: 'not-due' }

async function finalizeGroupDeletion(opts: {
  groupId: string
  now?: Date
  requireDue: boolean
  boss: SpliitBoss | null
  actor?: { accountId: string }
  onlyIfLastActiveMember?: boolean
}): Promise<FinalizeGroupDeletionResult> {
  const { groupId, requireDue, boss } = opts

  const result = await prisma.$transaction(async (tx) => {
    await lockGroup(tx, groupId)
    const group = await tx.group.findUnique({
      where: { id: groupId },
      select: {
        id: true,
        ledgerId: true,
        friendPairKey: true,
        archived: true,
        scheduledDeletionAt: true,
        deletionRequestedById: true,
        groupType: true,
      },
    })
    if (!group) {
      if (requireDue) return { status: 'not-found' as const }
      throw new Error('Invalid group ID')
    }
    const lifecycle = await assertFriendLedgerDeletionAllowed({
      client: tx,
      group: {
        id: group.id,
        groupType: group.groupType,
        ledgerId: group.ledgerId,
        friendPairKey: group.friendPairKey,
      },
      // Account erasure cannot be blocked by an unsettled pair; its forced
      // path reports final deletion while preserving shared-history ledgers.
      allowUnsettled: opts.onlyIfLastActiveMember,
    })
    // `archived` is the durable archive-intent marker for scheduled FRIEND
    // archival; it survives even if the last shared expense is deleted during
    // the grace period. Never hard-delete a group carrying that intent.
    const archiveInsteadOfDelete =
      lifecycle.archiveOnFinalize ||
      (group.groupType === GroupType.FRIEND &&
        group.archived &&
        group.scheduledDeletionAt != null)

    if (opts.onlyIfLastActiveMember) {
      const actorAccountId = opts.actor?.accountId
      if (!actorAccountId) {
        throw new Error('Group deletion actor is required')
      }
      const others = await tx.groupMember.count({
        where: {
          groupId,
          status: GroupMemberStatus.ACTIVE,
          accountId: { not: actorAccountId },
        },
      })
      const member = await tx.groupMember.findUnique({
        where: {
          groupId_accountId: { groupId, accountId: actorAccountId },
        },
        select: { status: true },
      })
      if (others > 0 || member?.status !== GroupMemberStatus.ACTIVE) {
        throw new Error(
          'Group membership changed during account deletion; retry',
        )
      }
    }

    const now = opts.now ?? new Date()
    if (requireDue) {
      if (!group.scheduledDeletionAt) {
        return { status: 'not-scheduled' as const }
      }
      if (group.scheduledDeletionAt.getTime() > now.getTime()) {
        return { status: 'not-due' as const }
      }
    }

    const documents = archiveInsteadOfDelete
      ? []
      : await tx.expenseDocument.findMany({
          where: { ledgerId: group.ledgerId },
          select: { url: true },
        })
    const documentUrls = documents.map((doc) => doc.url)
    const actorAccountId =
      opts.actor?.accountId ?? group.deletionRequestedById ?? null

    // The last-member account erasure path is internal cleanup, not a notice
    // to other members (there are none); skip all group-deletion notices.
    if (!opts.onlyIfLastActiveMember) {
      await planGroupDeletionNotifications(
        tx,
        {
          groupId,
          actorAccountId,
          event: archiveInsteadOfDelete ? 'archived' : 'deleted',
          scheduledDeletionAt: group.scheduledDeletionAt ?? now,
          ...(archiveInsteadOfDelete ? { archive: true } : {}),
        },
        { boss },
      )
    }

    if (await hasEligibleWebhookEndpoints(tx, groupId, 'deleted')) {
      const expenseRows =
        (await tx.expense.findMany({
          where: { ledgerId: group.ledgerId },
          select: { id: true },
          orderBy: { createdAt: 'asc' },
        })) ?? []
      const snapshots = (
        await loadExpenseSnapshotsChunked(
          tx,
          expenseRows.map(({ id }) => id),
        )
      ).map((expense) => ({ expense }))
      await planExpenseBatchWebhook({
        tx,
        boss,
        sourceKey: `group:${groupId}:deleted:webhook-v1`,
        groupId,
        actorAccountId,
        operation: 'deleted',
        source: 'group-deletion',
        occurredAt: now,
        expenses: snapshots,
        allowAfterDelete: true,
      })
    }

    // When a queue exists, attachment cleanup rides in this transaction so a
    // rolled-back deletion never enqueues S3 deletes. Without a queue, the
    // caller deletes directly only after commit. Settled shared-history friend
    // ledgers are archived below, so their documents stay with the ledger.
    if (!archiveInsteadOfDelete && boss) {
      const db = bossTransactionDb(tx)
      for (const url of documentUrls) {
        const jobId = await sendJob(
          boss,
          JOB_NAMES.GROUP_DOCUMENT_DELETE,
          { url },
          { db },
        )
        if (!jobId) {
          throw new Error('Unable to enqueue group attachment deletion')
        }
      }
    }

    if (archiveInsteadOfDelete) {
      // Keep the group, ledger, expenses, and native settlement rows so the
      // next pair reuse restores the same accounting context instead of
      // projecting historical shared obligations onto an empty ledger.
      // Clear the pending-deletion marker before touching recurring rows:
      // the database guard rejects financial writes while the deadline is set.
      await tx.group.update({
        where: { id: groupId },
        data: {
          archived: true,
          deletionRequestedAt: null,
          deletionRequestedById: null,
          scheduledDeletionAt: null,
        },
      })
      await tx.recurringExpenseSeries.updateMany({
        where: { ledgerId: group.ledgerId, status: 'ACTIVE' },
        data: {
          status: 'PAUSED',
          version: { increment: 1 },
          templateVersion: { increment: 1 },
        },
      })
      return { status: 'archived' as const }
    }

    // Clear the pending-deletion marker after the locked deadline recheck and
    // before deleting expenses: the database guard blocks financial writes
    // (including cascaded child-row deletes) while scheduledDeletionAt is set.
    await tx.group.update({
      where: { id: groupId },
      data: {
        deletionRequestedAt: null,
        deletionRequestedById: null,
        scheduledDeletionAt: null,
      },
    })

    // Explicitly remove ledger children before the ledger itself: document
    // rows restrict ledger deletion, and participant deletes restrict on
    // expense split rows, so the cascade order must not be left to chance.
    await tx.expenseDocument.deleteMany({
      where: { ledgerId: group.ledgerId },
    })
    await tx.expense.deleteMany({ where: { ledgerId: group.ledgerId } })
    await tx.group.delete({ where: { id: groupId } })
    await tx.ledger.delete({ where: { id: group.ledgerId } })

    return {
      status: 'deleted' as const,
      directDocumentUrls: boss ? [] : documentUrls,
    }
  }, GROUP_DELETION_TX_OPTIONS)

  if (result.status === 'deleted' && result.directDocumentUrls.length > 0) {
    await Promise.all(
      result.directDocumentUrls.map(async (url) => {
        try {
          await deleteS3Object(url)
        } catch {
          // Never include the URL (or raw provider error, which may echo the
          // object key) in logs.
          console.warn('[group-deletion] failed to delete an attachment')
        }
      }),
    )
  }
  return result
}

/**
 * Internal immediate-deletion path for account erasure (last active member).
 * Public group deletion always schedules first; this bypasses the deadline only
 * for the last-member erasure case, which already ran its own grace period and
 * must not leave a memberless group behind a pending schedule.
 */
export async function deleteGroup(opts: {
  groupId: string
  actor: { accountId: string }
  onlyIfLastActiveMember?: boolean
}): Promise<{ deleted: true }> {
  if (!opts.onlyIfLastActiveMember) {
    throw new Error(
      'Immediate group deletion is only available for last-member account erasure',
    )
  }
  const boss = await getApiBoss()
  const result = await finalizeGroupDeletion({
    groupId: opts.groupId,
    requireDue: false,
    boss,
    actor: opts.actor,
    onlyIfLastActiveMember: true,
  })
  if (result.status !== 'deleted' && result.status !== 'archived') {
    throw new Error('Invalid group ID')
  }
  return { deleted: true }
}

/**
 * Finalize one group whose scheduled deletion deadline has passed. Shared by
 * the sweep job and targeted callers (tests/operators) so scoped callers never
 * have to run an unscoped sweep. The locked deadline recheck always applies.
 */
export async function finalizeDueGroupDeletion(
  groupId: string,
  opts: { now?: Date; boss?: SpliitBoss | null } = {},
): Promise<
  | { finalized: true }
  | { finalized: false; reason: 'not-found' | 'not-scheduled' | 'not-due' }
> {
  const boss = opts.boss === undefined ? await getApiBoss() : opts.boss
  const result = await finalizeGroupDeletion({
    groupId,
    now: opts.now,
    requireDue: true,
    boss,
  })
  if (result.status === 'deleted' || result.status === 'archived') {
    return { finalized: true }
  }
  return { finalized: false, reason: result.status }
}

/**
 * Finalize every group whose scheduled deletion deadline has passed. Called by
 * the recurring group-deletion sweep job. Each group locks and rechecks its
 * deadline inside its own transaction; one failing group does not stop others
 * from being processed.
 */
export async function processDueGroupDeletions(
  opts: { now?: Date; boss?: SpliitBoss | null } = {},
): Promise<{
  due: number
  finalized: number
  skipped: number
  failed: number
}> {
  const sweepNow = opts.now ?? new Date()
  const dueGroups = await prisma.group.findMany({
    where: { scheduledDeletionAt: { lte: sweepNow } },
    select: { id: true },
    orderBy: { scheduledDeletionAt: 'asc' },
    take: GROUP_DELETION_SWEEP_BATCH_SIZE,
  })
  if (dueGroups.length === 0) {
    return { due: 0, finalized: 0, skipped: 0, failed: 0 }
  }

  const boss = opts.boss === undefined ? await getApiBoss() : opts.boss
  let finalized = 0
  let skipped = 0
  let failed = 0
  for (const { id: groupId } of dueGroups) {
    try {
      const result = await finalizeDueGroupDeletion(groupId, {
        now: opts.now,
        boss,
      })
      if (result.finalized) finalized++
      else skipped++
    } catch {
      failed++
      // Avoid logging the raw error/payload; it may contain attachment URLs.
      console.warn('[group-deletion] failed to finalize a group')
    }
  }
  return { due: dueGroups.length, finalized, skipped, failed }
}
