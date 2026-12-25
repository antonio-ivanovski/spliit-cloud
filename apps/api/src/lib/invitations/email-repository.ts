import {
  GroupInvitationStatus,
  GroupInvitationType,
  GroupType,
  Prisma,
  prisma,
} from '@spliit/db'

import {
  buildInvitationActivityData,
  logActivity,
  planNotificationForActivity,
} from '../api/activities'
import { getApiBoss } from '../api/boss'
import { randomId } from '../api/shared'
import {
  friendPairKey,
  reconcileSharedExpensePendingAcceptance,
} from '../api/shared-expenses/access'
import {
  assertSafePendingFriendAcceptance,
  removeDuplicatePendingFriendGroup,
} from '../api/shared-expenses/pending-acceptance'
import { releasePendingSharedParticipants } from '../api/shared-expenses/pending-release'
import { adjustSplitPresetsForRemovedParticipant } from '../api/split-presets'
import { removeParticipantFromSubgroup } from '../api/subgroups'
import { GROUP_PENDING_DELETION_MESSAGE } from '../group-write-lock'
import { getInvitationDisplayName } from './display'
import type { InvitationClock } from './effects/dependencies'
import {
  InvitationError,
  InviteDuplicateFriendLedgerError,
  InviteForbiddenError,
} from './effects/errors'
import { reconcileMemberLedgerParticipant } from './ledger-reconciliation'

class DuplicateFriendLedgerError extends Error {
  constructor(
    readonly invitationId: string,
    readonly groupId: string,
    readonly pairKey: string,
    readonly accountId: string,
  ) {
    super('Duplicate friend ledger')
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  )
}

/** Email match guard for accepting an email-targeted invitation. */
export function assertCanAcceptEmailInvitation(
  invitation: { email: string | null; type: GroupInvitationType },
  accountEmail: string,
) {
  if (invitation.type !== GroupInvitationType.EMAIL) {
    throw new InvitationError('This invitation is not an email invitation.')
  }
  if (
    !invitation.email ||
    invitation.email.toLowerCase() !== accountEmail.toLowerCase()
  ) {
    throw new InvitationError(
      'Invitation email does not match the authenticated account email',
    )
  }
}

/** Email match guard for declining an email-targeted invitation. */
export function assertCanDeclineEmailInvitation(
  invitation: { email: string | null; type: GroupInvitationType },
  accountEmail: string,
) {
  if (invitation.type !== GroupInvitationType.EMAIL) {
    throw new InvitationError('This invitation is not an email invitation.')
  }
  if (
    !invitation.email ||
    invitation.email.toLowerCase() !== accountEmail.toLowerCase()
  ) {
    throw new InvitationError('This invitation was not sent to your account.')
  }
}

/** Mark a pending invitation as declined by the invitee. */
export async function declineEmailInvitation(opts: {
  invitationId: string
  accountEmail: string
  accountId: string
}) {
  const boss = await getApiBoss()
  const { updated } = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "GroupInvitation" WHERE "id" = ${opts.invitationId} FOR UPDATE`
    const invitation = await tx.groupInvitation.findUnique({
      where: { id: opts.invitationId },
      include: {
        group: { select: { scheduledDeletionAt: true, groupType: true } },
      },
    })
    if (!invitation) throw new InvitationError('Invitation not found.')
    if (invitation.status !== GroupInvitationStatus.PENDING) {
      throw new InvitationError('Invitation is no longer pending.')
    }
    assertCanDeclineEmailInvitation(invitation, opts.accountEmail)
    if (invitation.group?.scheduledDeletionAt) {
      throw new InviteForbiddenError({
        message: GROUP_PENDING_DELETION_MESSAGE,
      })
    }
    if (invitation.group?.groupType === GroupType.FRIEND) {
      await releasePendingSharedParticipants({
        tx,
        pendingFriendGroupId: invitation.groupId,
      })
    }
    const updated = await tx.groupInvitation.update({
      where: { id: opts.invitationId },
      data: {
        status: GroupInvitationStatus.DECLINED,
      },
    })
    if (invitation.ledgerParticipantId) {
      await adjustSplitPresetsForRemovedParticipant(
        invitation.ledgerParticipantId,
        tx,
      )
      await removeParticipantFromSubgroup(invitation.ledgerParticipantId, tx)
    }
    const activity = await logActivity(
      invitation.groupId,
      {
        type: 'INVITATION_DECLINED',
        actor: { type: 'ACCOUNT', id: opts.accountId },
        subject: { type: 'INVITATION', id: opts.invitationId },
        data: buildInvitationActivityData({
          displayLabel: getInvitationDisplayName(invitation),
        }),
      },
      tx,
    )
    await planNotificationForActivity(tx, activity, {}, { boss })
    return { updated, activity }
  })
  return updated
}

/** Accept a pending email-targeted invitation for the current account. */
export async function acceptEmailInvitation(
  opts: {
    invitationId: string
    accountId: string
    accountEmail: string
    expectedGroupId?: string
  },
  { now }: InvitationClock,
) {
  const boss = await getApiBoss()
  try {
    const result = await prisma.$transaction(async (tx) => {
      // Serialize acceptance against revocation, retargeting, and other accepts.
      // Read authorization only after acquiring the invitation's write lock.
      await tx.$queryRaw`SELECT "id" FROM "GroupInvitation" WHERE "id" = ${opts.invitationId} FOR UPDATE`
      const invitation = await tx.groupInvitation.findUnique({
        where: { id: opts.invitationId },
        include: { group: { include: { ledger: true } } },
      })
      if (!invitation) {
        throw new InvitationError('Invitation not found')
      }
      if (opts.expectedGroupId && invitation.groupId !== opts.expectedGroupId) {
        throw new InvitationError('Invitation not found')
      }
      if (invitation.status !== GroupInvitationStatus.PENDING) {
        throw new InvitationError('Invitation is no longer pending')
      }
      assertCanAcceptEmailInvitation(invitation, opts.accountEmail)
      if (invitation.group?.scheduledDeletionAt) {
        throw new InviteForbiddenError({
          message: GROUP_PENDING_DELETION_MESSAGE,
        })
      }
      if (!invitation.group.ledger) {
        throw new Error('Group has no ledger')
      }

      if (invitation.group.groupType === GroupType.FRIEND) {
        await assertSafePendingFriendAcceptance({
          tx,
          pendingFriendGroupId: invitation.groupId,
          acceptedAccountId: opts.accountId,
          invitedById: invitation.invitedById,
        })
      }

      const member = await tx.groupMember.upsert({
        where: {
          groupId_accountId: {
            groupId: invitation.groupId,
            accountId: opts.accountId,
          },
        },
        create: {
          id: randomId(),
          groupId: invitation.groupId,
          accountId: opts.accountId,
          role: invitation.role,
          status: 'ACTIVE',
          joinedAt: now(),
        },
        update: {
          role: invitation.role,
          status: 'ACTIVE',
          joinedAt: now(),
          leftAt: null,
        },
      })

      await reconcileMemberLedgerParticipant(tx, {
        memberId: member.id,
        ledgerId: invitation.group.ledger!.id,
        pendingParticipantId: invitation.ledgerParticipantId,
      })

      if (invitation.group.groupType === GroupType.FRIEND) {
        const pairKey = friendPairKey(opts.accountId, invitation.invitedById!)
        try {
          await tx.group.update({
            where: { id: invitation.groupId },
            data: { friendPairKey: pairKey },
          })
        } catch (err) {
          if (isUniqueConstraintError(err)) {
            throw new DuplicateFriendLedgerError(
              invitation.id,
              invitation.groupId,
              pairKey,
              opts.accountId,
            )
          }
          throw err
        }
        await reconcileSharedExpensePendingAcceptance({
          tx,
          pendingFriendGroupId: invitation.groupId,
          acceptedAccountId: opts.accountId,
        })
      }

      await tx.groupInvitation.update({
        where: { id: invitation.id },
        data: {
          status: GroupInvitationStatus.ACCEPTED,
          acceptedById: opts.accountId,
          acceptedAt: now(),
        },
      })

      const activity = await logActivity(
        invitation.groupId,
        {
          type: 'INVITATION_ACCEPTED',
          actor: { type: 'ACCOUNT', id: opts.accountId },
          subject: { type: 'INVITATION', id: invitation.id },
          data: buildInvitationActivityData({
            displayLabel: getInvitationDisplayName(invitation),
          }),
        },
        tx,
      )

      await planNotificationForActivity(tx, activity, {}, { boss })

      return { member, activity }
    })
    return result.member
  } catch (err) {
    if (err instanceof DuplicateFriendLedgerError) {
      console.warn(
        `[friends] duplicate friend ledger detected while accepting email invitation ${err.invitationId}; reconciling stale group ${err.groupId}.`,
        err,
      )
      await removeDuplicatePendingFriendGroup({
        invitationId: err.invitationId,
        groupId: err.groupId,
        pairKey: err.pairKey,
        acceptedAccountId: err.accountId,
        kind: 'email',
      })
      throw new InviteDuplicateFriendLedgerError({
        message: 'A friend ledger already exists.',
      })
    }
    throw err
  }
}
