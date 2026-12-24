import {
  GroupInvitationStatus,
  GroupMemberStatus,
  GroupRole,
  GroupType,
  LedgerParticipantKind,
  prisma,
  type Prisma,
} from '@spliit/db'
import type { GroupActivityChange } from '@spliit/domain/activities'

import { assertGroupNotPendingDeletion } from '../group-write-lock'
import { getInvitationDisplayName } from '../invitations/display'
import {
  buildGroupActivityData,
  logActivity,
  planNotificationForActivity,
} from './activities'
import { getApiBoss } from './boss'
import { randomId } from './shared'
import { mergeSplitPresetParticipantReferences } from './split-presets'

/** One-way admin migration of an unlinked `LedgerParticipant` to an account. */
export async function linkUnlinkedParticipantToAccount(opts: {
  groupId: string
  ledgerParticipantId: string
  accountId: string
  actor: { accountId: string }
}): Promise<{ groupMemberId: string; ledgerParticipantId: string }> {
  const { groupId, ledgerParticipantId, accountId, actor } = opts
  const boss = await getApiBoss()

  const outcome = await prisma.$transaction(async (tx) => {
    const participant = await tx.ledgerParticipant.findUnique({
      where: { id: ledgerParticipantId },
      select: {
        id: true,
        kind: true,
        removedAt: true,
        groupMemberId: true,
        displayName: true,
        ledger: {
          select: {
            group: {
              select: {
                id: true,
                groupType: true,
                scheduledDeletionAt: true,
              },
            },
          },
        },
      },
    })
    if (!participant) {
      throw new Error('Ledger participant not found')
    }
    if (participant.ledger.group?.id !== groupId) {
      throw new Error('Ledger participant does not belong to this group')
    }
    assertGroupNotPendingDeletion(participant.ledger.group)
    if (participant.ledger.group?.groupType === GroupType.FRIEND) {
      throw new Error('Cannot add members to a friend ledger')
    }
    if (participant.kind !== LedgerParticipantKind.UNLINKED_PARTICIPANT) {
      throw new Error('Ledger participant is not unlinked')
    }
    if (participant.removedAt) {
      throw new Error('Ledger participant has been removed')
    }
    if (participant.groupMemberId) {
      throw new Error('Ledger participant is already linked to a member')
    }

    const account = await tx.user.findUnique({
      where: { id: accountId },
      select: { id: true, name: true },
    })
    if (!account) {
      throw new Error('Account not found')
    }

    const existingMember = await tx.groupMember.findUnique({
      where: { groupId_accountId: { groupId, accountId } },
    })

    let groupMemberId: string
    if (existingMember) {
      const reactivated = await tx.groupMember.update({
        where: { id: existingMember.id },
        data: {
          status: GroupMemberStatus.ACTIVE,
          joinedAt: existingMember.joinedAt ?? new Date(),
          leftAt: null,
        },
      })
      groupMemberId = reactivated.id
    } else {
      const created = await tx.groupMember.create({
        data: {
          id: randomId(),
          groupId,
          accountId,
          role: GroupRole.MEMBER,
          status: GroupMemberStatus.ACTIVE,
          joinedAt: new Date(),
        },
      })
      groupMemberId = created.id
    }

    const existingLp = await tx.ledgerParticipant.findUnique({
      where: { groupMemberId },
    })
    if (existingLp && existingLp.id !== participant.id) {
      await mergeLedgerParticipantReferences(tx, {
        sourceId: participant.id,
        targetId: existingLp.id,
      })
      await tx.ledgerParticipant.delete({ where: { id: participant.id } })

      const mergedChanges: GroupActivityChange[] = [
        {
          field: 'linkedParticipant',
          before: participant.displayName ?? 'Unknown participant',
          after: `Merged with ${account.name ?? 'existing member'}`,
        },
      ]

      const activityData = buildGroupActivityData({
        summary: account.name ?? 'Participant merged',
        changedFields: ['linkedParticipant'],
        changes: mergedChanges,
      })
      const activity = await logActivity(
        groupId,
        {
          type: 'GROUP_UPDATED',
          actor: { type: 'ACCOUNT', id: actor.accountId },
          subject: { type: 'GROUP', id: groupId },
          data: activityData,
        },
        tx,
      )

      await planNotificationForActivity(tx, activity, {}, { boss })
      return {
        result: { groupMemberId, ledgerParticipantId: existingLp.id },
        activity,
        activityData,
      }
    }

    await tx.ledgerParticipant.update({
      where: { id: participant.id },
      data: {
        groupMemberId,
        kind: LedgerParticipantKind.ACCOUNT_MEMBER,
        displayName: null,
      },
    })

    const linkChanges: GroupActivityChange[] = [
      {
        field: 'linkedParticipant',
        before: participant.displayName ?? 'Unknown participant',
        after: account.name ?? 'Linked to account',
      },
    ]

    const activityData = buildGroupActivityData({
      summary: account.name ?? 'Participant linked',
      changedFields: ['linkedParticipant'],
      changes: linkChanges,
    })
    const activity = await logActivity(
      groupId,
      {
        type: 'GROUP_UPDATED',
        actor: { type: 'ACCOUNT', id: actor.accountId },
        subject: { type: 'GROUP', id: groupId },
        data: activityData,
      },
      tx,
    )

    await planNotificationForActivity(tx, activity, {}, { boss })
    return {
      result: { groupMemberId, ledgerParticipantId: participant.id },
      activity,
      activityData,
    }
  })
  return outcome.result
}

/** Rewrite all expense references from one `LedgerParticipant` id to another. */
export async function mergeLedgerParticipantReferences(
  tx: Prisma.TransactionClient,
  opts: { sourceId: string; targetId: string },
): Promise<void> {
  const { sourceId, targetId } = opts

  await coalesceExpenseReferences(tx.expensePaidBy, sourceId, targetId)
  await coalesceExpenseReferences(tx.expensePaidFor, sourceId, targetId)
  await coalesceExpenseReferences(
    tx.expenseItemizedRemainderPaidFor,
    sourceId,
    targetId,
  )
  await coalesceExpenseItemReferences(tx.expenseItemPaidFor, sourceId, targetId)
  await mergeSplitPresetParticipantReferences(sourceId, targetId, tx)

  await tx.expensePaidBy.updateMany({
    where: { ledgerParticipantId: sourceId },
    data: { ledgerParticipantId: targetId },
  })
  await tx.expensePaidFor.updateMany({
    where: { ledgerParticipantId: sourceId },
    data: { ledgerParticipantId: targetId },
  })
  await tx.expenseItemizedRemainderPaidFor.updateMany({
    where: { ledgerParticipantId: sourceId },
    data: { ledgerParticipantId: targetId },
  })
  await tx.expenseItemPaidFor.updateMany({
    where: { ledgerParticipantId: sourceId },
    data: { ledgerParticipantId: targetId },
  })
}

async function coalesceExpenseReferences<
  T extends {
    findMany: (args: {
      where: { ledgerParticipantId: string }
    }) => Promise<Array<{ expenseId: string; shares: number }>>
    findUnique: (args: {
      where: {
        expenseId_ledgerParticipantId: {
          expenseId: string
          ledgerParticipantId: string
        }
      }
    }) => Promise<{ expenseId: string; shares: number } | null>
    update: (args: {
      where: {
        expenseId_ledgerParticipantId: {
          expenseId: string
          ledgerParticipantId: string
        }
      }
      data: { shares: number }
    }) => Promise<unknown>
    delete: (args: {
      where: {
        expenseId_ledgerParticipantId: {
          expenseId: string
          ledgerParticipantId: string
        }
      }
    }) => Promise<unknown>
  },
>(table: T, sourceId: string, targetId: string): Promise<void> {
  const sourceRows = await table.findMany({
    where: { ledgerParticipantId: sourceId },
  })
  for (const row of sourceRows) {
    const target = await table.findUnique({
      where: {
        expenseId_ledgerParticipantId: {
          expenseId: row.expenseId,
          ledgerParticipantId: targetId,
        },
      },
    })
    if (!target) continue
    await table.update({
      where: {
        expenseId_ledgerParticipantId: {
          expenseId: target.expenseId,
          ledgerParticipantId: targetId,
        },
      },
      data: { shares: target.shares + row.shares },
    })
    await table.delete({
      where: {
        expenseId_ledgerParticipantId: {
          expenseId: row.expenseId,
          ledgerParticipantId: sourceId,
        },
      },
    })
  }
}

async function coalesceExpenseItemReferences<
  T extends {
    findMany: (args: {
      where: { ledgerParticipantId: string }
    }) => Promise<Array<{ expenseItemId: string; shares: number }>>
    findUnique: (args: {
      where: {
        expenseItemId_ledgerParticipantId: {
          expenseItemId: string
          ledgerParticipantId: string
        }
      }
    }) => Promise<{ expenseItemId: string; shares: number } | null>
    update: (args: {
      where: {
        expenseItemId_ledgerParticipantId: {
          expenseItemId: string
          ledgerParticipantId: string
        }
      }
      data: { shares: number }
    }) => Promise<unknown>
    delete: (args: {
      where: {
        expenseItemId_ledgerParticipantId: {
          expenseItemId: string
          ledgerParticipantId: string
        }
      }
    }) => Promise<unknown>
  },
>(table: T, sourceId: string, targetId: string): Promise<void> {
  const sourceRows = await table.findMany({
    where: { ledgerParticipantId: sourceId },
  })
  for (const row of sourceRows) {
    const target = await table.findUnique({
      where: {
        expenseItemId_ledgerParticipantId: {
          expenseItemId: row.expenseItemId,
          ledgerParticipantId: targetId,
        },
      },
    })
    if (!target) continue
    await table.update({
      where: {
        expenseItemId_ledgerParticipantId: {
          expenseItemId: target.expenseItemId,
          ledgerParticipantId: targetId,
        },
      },
      data: { shares: target.shares + row.shares },
    })
    await table.delete({
      where: {
        expenseItemId_ledgerParticipantId: {
          expenseItemId: row.expenseItemId,
          ledgerParticipantId: sourceId,
        },
      },
    })
  }
}

/**
 * One-way admin migration of an unlinked `LedgerParticipant` onto the
 * materialized `LedgerParticipant` of a pending invitation.
 */
export async function linkUnlinkedParticipantToPendingInvite(opts: {
  groupId: string
  ledgerParticipantId: string
  pendingInvitationId: string
  actor: { accountId: string }
}): Promise<{ groupMemberId: null; ledgerParticipantId: string }> {
  const { groupId, ledgerParticipantId, pendingInvitationId, actor } = opts
  const boss = await getApiBoss()

  const outcome = await prisma.$transaction(async (tx) => {
    const participant = await tx.ledgerParticipant.findUnique({
      where: { id: ledgerParticipantId },
      select: {
        id: true,
        kind: true,
        removedAt: true,
        groupMemberId: true,
        displayName: true,
        ledger: {
          select: {
            id: true,
            group: { select: { id: true, scheduledDeletionAt: true } },
          },
        },
      },
    })
    if (!participant) {
      throw new Error('Ledger participant not found')
    }
    if (participant.ledger.group?.id !== groupId) {
      throw new Error('Ledger participant does not belong to this group')
    }
    assertGroupNotPendingDeletion(participant.ledger.group)
    if (participant.kind !== LedgerParticipantKind.UNLINKED_PARTICIPANT) {
      throw new Error('Ledger participant is not unlinked')
    }
    if (participant.removedAt) {
      throw new Error('Ledger participant has been removed')
    }
    if (participant.groupMemberId) {
      throw new Error('Ledger participant is already linked to a member')
    }

    const invitation = await tx.groupInvitation.findUnique({
      where: { id: pendingInvitationId },
      include: {
        ledgerParticipant: {
          select: { id: true, ledgerId: true, groupMemberId: true },
        },
      },
    })
    if (!invitation) {
      throw new Error('Invitation not found')
    }
    if (invitation.groupId !== groupId) {
      throw new Error('Invitation does not belong to this group')
    }
    if (invitation.status !== GroupInvitationStatus.PENDING) {
      throw new Error('Invitation is not pending')
    }
    const targetLp = invitation.ledgerParticipant
    if (!targetLp) {
      throw new Error('Invitation has no materialized ledger participant')
    }
    if (targetLp.ledgerId !== participant.ledger.id) {
      throw new Error('Invitation ledger participant is in a different ledger')
    }
    if (targetLp.id === participant.id) {
      throw new Error('Cannot merge a participant into itself')
    }

    await mergeLedgerParticipantReferences(tx, {
      sourceId: participant.id,
      targetId: targetLp.id,
    })
    await tx.ledgerParticipant.delete({ where: { id: participant.id } })

    const mergedInviteChanges: GroupActivityChange[] = [
      {
        field: 'linkedParticipant',
        before: participant.displayName ?? 'Unknown participant',
        after: getInvitationDisplayName(invitation),
      },
    ]

    const activityData = buildGroupActivityData({
      summary: getInvitationDisplayName(invitation),
      changedFields: ['linkedParticipant'],
      changes: mergedInviteChanges,
    })
    const activity = await logActivity(
      groupId,
      {
        type: 'GROUP_UPDATED',
        actor: { type: 'ACCOUNT', id: actor.accountId },
        subject: { type: 'GROUP', id: groupId },
        data: activityData,
      },
      tx,
    )

    await planNotificationForActivity(tx, activity, {}, { boss })
    return {
      result: { groupMemberId: null, ledgerParticipantId: targetLp.id },
      activity,
      activityData,
    }
  })
  return outcome.result
}

/** List the unlinked `LedgerParticipant` rows in a group. */
export async function listUnlinkedParticipants(groupId: string): Promise<
  Array<{
    id: string
    displayName: string | null
  }>
> {
  const group = await prisma.group.findUnique({
    where: { id: groupId },
    select: { ledgerId: true },
  })
  if (!group?.ledgerId) return []
  return prisma.ledgerParticipant.findMany({
    where: {
      ledgerId: group.ledgerId,
      kind: 'UNLINKED_PARTICIPANT',
      removedAt: null,
      invitations: { none: { status: 'PENDING' } },
    },
    orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
    select: { id: true, displayName: true },
  })
}
