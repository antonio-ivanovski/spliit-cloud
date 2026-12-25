import { GroupInvitationStatus, prisma, type Prisma } from '@spliit/db'

import { InvitationError } from '../../invitations/effects/errors'
import {
  lockSharedExpense,
  reconcileSharedExpensePendingAcceptance,
  type TxClient,
} from './access'
import { safePendingFriendDisplayName } from './shareable-friends'

export type DuplicatePendingFriendCleanupResult =
  | { status: 'removed' }
  | { status: 'retained-nonempty' }
  | { status: 'failed' }

/**
 * Reject accepting a pending friend invitation when it would create a
 * self-pair, use a deleted inviter, or relink shared-expense participants onto
 * an account that is already active in the same shared expense (or when a
 * shared expense carries multiple pending rows for the same invitation).
 *
 * Shared expense rows are locked before re-reading so concurrent accepts of
 * different pending friends cannot both pass validation and produce duplicate
 * account participants.
 */
export async function assertSafePendingFriendAcceptance(args: {
  tx: TxClient
  pendingFriendGroupId: string
  acceptedAccountId: string
  invitedById: string | null
}): Promise<void> {
  const { tx, pendingFriendGroupId, acceptedAccountId, invitedById } = args
  if (!invitedById) {
    throw new InvitationError(
      'This friend invitation can no longer be accepted because the inviter account was deleted.',
    )
  }
  if (invitedById === acceptedAccountId) {
    throw new InvitationError(
      'You cannot accept a friend invitation from yourself.',
    )
  }

  const initialPending = await tx.sharedExpenseParticipant.findMany({
    where: { pendingFriendGroupId, removedAt: null },
    select: { sharedExpenseId: true },
  })
  if (initialPending.length === 0) return

  const sharedExpenseIds = [
    ...new Set(initialPending.map((row) => row.sharedExpenseId)),
  ].sort()
  for (const sharedExpenseId of sharedExpenseIds) {
    await lockSharedExpense(tx, sharedExpenseId)
  }

  // Re-read under the shared-expense locks: another acceptance may have
  // relinked a row while we waited.
  const pendingParticipants = await tx.sharedExpenseParticipant.findMany({
    where: { pendingFriendGroupId, removedAt: null },
    select: { id: true, sharedExpenseId: true },
  })
  if (pendingParticipants.length === 0) return

  const participantIdsBySharedExpense = new Map<string, string[]>()
  for (const participant of pendingParticipants) {
    const ids = participantIdsBySharedExpense.get(participant.sharedExpenseId)
    if (ids) ids.push(participant.id)
    else {
      participantIdsBySharedExpense.set(participant.sharedExpenseId, [
        participant.id,
      ])
    }
  }

  for (const [
    sharedExpenseId,
    participantIds,
  ] of participantIdsBySharedExpense) {
    if (participantIds.length > 1) {
      throw new InvitationError(
        'This shared expense has multiple pending entries for this friend invitation and cannot be reconciled safely.',
      )
    }
    const existingParticipant = await tx.sharedExpenseParticipant.findFirst({
      where: {
        sharedExpenseId,
        removedAt: null,
        accountId: acceptedAccountId,
        id: { notIn: participantIds },
      },
      select: { id: true },
    })
    if (existingParticipant) {
      throw new InvitationError(
        'Your account is already a participant in this shared expense, so this friend invitation cannot be accepted there without duplicating it.',
      )
    }
  }
}

async function hasNonEmptyNativeLedgerData(
  tx: TxClient,
  args: { groupId: string; ledgerId: string },
): Promise<boolean> {
  const { groupId, ledgerId } = args
  if ((await tx.expense.count({ where: { ledgerId } })) > 0) return true
  if ((await tx.expenseDocument.count({ where: { ledgerId } })) > 0) return true
  if ((await tx.recurringExpenseSeries.count({ where: { ledgerId } })) > 0)
    return true
  if ((await tx.sharedExpense.count({ where: { ledgerId } })) > 0) return true
  if ((await tx.groupBudget.count({ where: { ledgerId } })) > 0) return true
  if ((await tx.splitPreset.count({ where: { groupId } })) > 0) return true
  if ((await tx.subgroup.count({ where: { groupId } })) > 0) return true
  return false
}

/**
 * Safely resolve a duplicate pending FRIEND group after another FRIEND ledger
 * for the same account pair won the unique `friendPairKey` race.
 *
 * Shared-expense participants are reconciled to the accepting account when it
 * is safe to do so. A stale group whose native ledger contains financial data
 * is retained (with its pending invitation) so that history remains reachable
 * to its owner instead of being orphaned; general ledger merging is not
 * attempted. Only a provably empty duplicate group and its empty ledger are
 * deleted. Any failure leaves the group and invitation intact.
 */
export async function removeDuplicatePendingFriendGroup(args: {
  invitationId: string
  groupId: string
  pairKey: string
  acceptedAccountId: string
  kind: 'email' | 'link'
}): Promise<DuplicatePendingFriendCleanupResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "GroupInvitation" WHERE "id" = ${args.invitationId} FOR UPDATE`

      const invitation = await tx.groupInvitation.findUnique({
        where: { id: args.invitationId },
        select: { groupId: true, invitedById: true },
      })
      if (!invitation) {
        const existingGroup = await tx.group.findUnique({
          where: { id: args.groupId },
          select: { id: true },
        })
        if (!existingGroup) return { status: 'removed' as const }
        throw new Error(
          'Duplicate friend cleanup invitation is missing for the stale pending group.',
        )
      }
      if (invitation.groupId !== args.groupId) {
        throw new Error(
          'Duplicate friend invitation does not match the stale pending group.',
        )
      }

      await assertSafePendingFriendAcceptance({
        tx,
        pendingFriendGroupId: args.groupId,
        acceptedAccountId: args.acceptedAccountId,
        invitedById: invitation.invitedById,
      })

      await tx.$queryRaw`SELECT "id" FROM "Group" WHERE "id" = ${args.groupId} FOR UPDATE`

      const stale = await tx.group.findUnique({
        where: { id: args.groupId },
        select: {
          ledgerId: true,
          members: {
            select: {
              account: { select: { name: true } },
              ledgerParticipant: {
                select: { id: true, displayName: true },
              },
            },
          },
          invitations: {
            where: { status: GroupInvitationStatus.PENDING },
            select: {
              type: true,
              email: true,
              temporaryName: true,
              label: true,
              ledgerParticipantId: true,
            },
          },
        },
      })
      if (!stale) return { status: 'removed' as const }

      await reconcileSharedExpensePendingAcceptance({
        tx,
        pendingFriendGroupId: args.groupId,
        acceptedAccountId: args.acceptedAccountId,
      })

      if (
        await hasNonEmptyNativeLedgerData(tx, {
          groupId: args.groupId,
          ledgerId: stale.ledgerId,
        })
      ) {
        for (const member of stale.members) {
          const participant = member.ledgerParticipant
          if (!participant || participant.displayName?.trim()) continue
          const name = member.account?.name?.trim()
          if (!name) continue
          await tx.ledgerParticipant.update({
            where: { id: participant.id },
            data: { displayName: name },
          })
        }
        for (const pendingInvitation of stale.invitations) {
          if (!pendingInvitation.ledgerParticipantId) continue
          const invitationEmail = pendingInvitation.email.trim()
          const legacyEmailFallbacks: Prisma.LedgerParticipantWhereInput[] =
            invitationEmail
              ? [
                  {
                    displayName: {
                      equals: invitationEmail,
                      mode: 'insensitive',
                    },
                  },
                ]
              : []
          await tx.ledgerParticipant.updateMany({
            where: {
              id: pendingInvitation.ledgerParticipantId,
              OR: [
                { displayName: null },
                { displayName: '' },
                ...legacyEmailFallbacks,
              ],
            },
            data: {
              displayName: safePendingFriendDisplayName(pendingInvitation),
            },
          })
        }
        // The retained group is real history, not a selectable pending
        // friend. Revoke its pending invitations so they can never be
        // accepted or used to start new shared expenses while keeping the
        // rows and their ledger participants intact.
        await tx.groupInvitation.updateMany({
          where: {
            groupId: args.groupId,
            status: GroupInvitationStatus.PENDING,
          },
          data: {
            status: GroupInvitationStatus.REVOKED,
            revokedAt: new Date(),
            linkToken: null,
          },
        })
        console.warn(
          `[friends] retained duplicate friend ${args.kind} group ${args.groupId} for pair ${args.pairKey} because its ledger contains financial history.`,
        )
        return { status: 'retained-nonempty' as const }
      }

      await tx.group.delete({ where: { id: args.groupId } })
      await tx.ledger.delete({ where: { id: stale.ledgerId } })
      return { status: 'removed' as const }
    })
  } catch (cleanupErr) {
    console.warn(
      `[friends] failed to remove duplicate friend ${args.kind} group ${args.groupId} for pair ${args.pairKey}; preserving the group and invitation.`,
      cleanupErr,
    )
    return { status: 'failed' }
  }
}
