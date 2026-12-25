import {
  GroupInvitationStatus,
  GroupInvitationType,
  GroupMemberStatus,
  GroupType,
  prisma,
  type GroupRole,
  type Prisma,
} from '@spliit/db'
import type { SpliitBoss } from '@spliit/jobs'

import {
  buildInvitationActivityData,
  logActivity,
  planNotificationForActivity,
} from '../api/activities'
import {
  createSettlementExpensesForLeave,
  getGroupBalances,
} from '../api/balances'
import { getApiBoss } from '../api/boss'
import { randomId } from '../api/shared'
import { releasePendingSharedParticipants } from '../api/shared-expenses/pending-release'
import { adjustSplitPresetsForRemovedParticipant } from '../api/split-presets'
import { removeParticipantFromSubgroup } from '../api/subgroups'
import { isEmailDeliveryEnabled } from '../env'
import { GROUP_PENDING_DELETION_MESSAGE } from '../group-write-lock'
import { sendEmail } from '../mail/send'
import { renderInvitationEmail } from '../mail/templates/invitation'
import { allowUserGeneratedEmail } from '../outbound-email-rate-limit'
import { planSettlementWebhookBatch } from '../webhooks/planner'
import { getInvitationDisplayName } from './display'
import { InvitationError, InviteForbiddenError } from './effects/errors'
import { materializePendingInvitationParticipant } from './ledger-reconciliation'

export { InvitationError } from './effects/errors'
export {
  assertCanAcceptEmailInvitation,
  assertCanDeclineEmailInvitation,
} from './email-repository'

export type CreateInvitationInput = {
  groupId: string
  email: string
  role: GroupRole
  inviterAccountId: string
  /** Pending-only label. Ignored after acceptance. */
  temporaryName?: string | null
  ledgerParticipantId?: string | null
  notificationBoss?: SpliitBoss | null
  tx?: Prisma.TransactionClient
}

type InvitationClient = Prisma.TransactionClient | typeof prisma

export async function assertNotInvitingSelf(
  inviterAccountId: string,
  normalizedEmail: string,
  client: InvitationClient = prisma,
) {
  const inviter = await client.user.findUnique({
    where: { id: inviterAccountId },
  })
  if (inviter && inviter.email.toLowerCase() === normalizedEmail) {
    throw new InvitationError(
      'You cannot invite yourself to a group you belong to.',
    )
  }
}

export async function assertNotExistingMember(
  groupId: string,
  normalizedEmail: string,
  client: InvitationClient = prisma,
) {
  const existingMember = await client.groupMember.findFirst({
    where: {
      groupId,
      account: { email: { equals: normalizedEmail, mode: 'insensitive' } },
      status: GroupMemberStatus.ACTIVE,
    },
    select: { id: true },
  })
  if (existingMember) {
    throw new InvitationError('This person is already a member of the group.')
  }
}

export async function assertNoConflictingEmailInvitation(
  groupId: string,
  normalizedEmail: string,
  excludeInvitationId?: string,
  client: InvitationClient = prisma,
) {
  const existingPending = await client.groupInvitation.findFirst({
    where: {
      groupId,
      type: GroupInvitationType.EMAIL,
      email: { equals: normalizedEmail, mode: 'insensitive' },
      status: GroupInvitationStatus.PENDING,
      ...(excludeInvitationId ? { id: { not: excludeInvitationId } } : {}),
    },
    select: { id: true },
  })
  if (existingPending) {
    throw new InvitationError(
      'An invitation is already pending for this email. Revoke the existing one below and try again.',
    )
  }
}

/** Find a pending EMAIL invitation for a group and email, if any. */
export async function findPendingEmailInvitation(
  groupId: string,
  email: string,
) {
  return prisma.groupInvitation.findFirst({
    where: {
      groupId,
      type: GroupInvitationType.EMAIL,
      status: GroupInvitationStatus.PENDING,
      email: { equals: email, mode: 'insensitive' },
    },
    select: { id: true, role: true, type: true },
  })
}

/** Create an email-targeted invitation. */
export async function createEmailInvitation({
  groupId,
  email,
  role,
  inviterAccountId,
  temporaryName,
  ledgerParticipantId,
  notificationBoss,
  tx: suppliedTx,
}: CreateInvitationInput) {
  const normalizedEmail = email.toLowerCase()
  const client = suppliedTx ?? prisma

  await assertNotInvitingSelf(inviterAccountId, normalizedEmail, client)
  await assertNotExistingMember(groupId, normalizedEmail, client)
  await assertNoConflictingEmailInvitation(
    groupId,
    normalizedEmail,
    undefined,
    client,
  )

  // When the destination matches an existing account, the account profile
  // name is authoritative and overwrites any submitted temporary name —
  // mirroring the pending-invitation manage path so pending rows and emails
  // are consistent.
  const matchedAccount = await client.user.findFirst({
    where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
    select: { name: true },
  })
  const effectiveTemporaryName = matchedAccount
    ? matchedAccount.name
    : (temporaryName ?? null)

  const boss =
    notificationBoss !== undefined ? notificationBoss : await getApiBoss()
  const run = async (tx: Prisma.TransactionClient) => {
    const group = await tx.group.findUnique({
      where: { id: groupId },
      select: { scheduledDeletionAt: true },
    })
    if (group?.scheduledDeletionAt) {
      throw new InviteForbiddenError({
        message: GROUP_PENDING_DELETION_MESSAGE,
      })
    }
    const participantId = await materializePendingInvitationParticipant(tx, {
      groupId,
      suppliedParticipantId: ledgerParticipantId,
      displayName: effectiveTemporaryName,
    })

    const invitation = await tx.groupInvitation.create({
      data: {
        id: randomId(),
        type: GroupInvitationType.EMAIL,
        groupId,
        email: normalizedEmail,
        role,
        temporaryName: effectiveTemporaryName,
        invitedById: inviterAccountId,
        ledgerParticipantId: participantId,
      },
    })

    const activity = await logActivity(
      groupId,
      {
        type: 'INVITATION_CREATED',
        actor: { type: 'ACCOUNT', id: inviterAccountId },
        subject: { type: 'INVITATION', id: invitation.id },
        data: buildInvitationActivityData({
          displayLabel: getInvitationDisplayName(invitation),
          invitationType: 'EMAIL',
          role,
        }),
      },
      tx,
    )

    await planNotificationForActivity(tx, activity, {}, { boss })
    return invitation
  }
  return suppliedTx ? run(suppliedTx) : prisma.$transaction(run)
}

export const createInvitation = createEmailInvitation

export async function listGroupInvitations(groupId: string) {
  return prisma.groupInvitation.findMany({
    where: { groupId },
    orderBy: [{ createdAt: 'desc' }],
  })
}

export async function isInvitationParticipantUnused(args: {
  groupId: string
  ledgerParticipantId: string | null
}): Promise<boolean> {
  if (!args.ledgerParticipantId) return true
  const unusedParticipantIds = await getUnusedInvitationParticipantIds({
    groupId: args.groupId,
    ledgerParticipantIds: [args.ledgerParticipantId],
  })
  return unusedParticipantIds.has(args.ledgerParticipantId)
}

export async function getUnusedInvitationParticipantIds(args: {
  groupId: string
  ledgerParticipantIds: Array<string | null>
}): Promise<Set<string>> {
  const participantIds = [
    ...new Set(
      args.ledgerParticipantIds.filter(
        (participantId): participantId is string => participantId !== null,
      ),
    ),
  ]
  if (participantIds.length === 0) return new Set()

  const [participants, balances] = await Promise.all([
    prisma.ledgerParticipant.findMany({
      where: { id: { in: participantIds } },
      select: {
        id: true,
        _count: {
          select: {
            expensesPaidByList: true,
            expensesPaidFor: true,
            expenseItemPaidFor: true,
            expenseItemizedRemainderPaidFor: true,
          },
        },
      },
    }),
    getGroupBalances(args.groupId, undefined, undefined, {
      includeSharedExpenses: false,
    }),
  ])

  const unused: string[] = []
  for (const participant of participants) {
    const counts = participant._count
    const usedInExpense =
      counts.expensesPaidByList > 0 ||
      counts.expensesPaidFor > 0 ||
      counts.expenseItemPaidFor > 0 ||
      counts.expenseItemizedRemainderPaidFor > 0
    if (!usedInExpense && (balances[participant.id]?.total ?? 0) === 0) {
      unused.push(participant.id)
    }
  }
  return new Set(unused)
}

export class RevokeInvitationPreconditionError extends Error {
  constructor(
    public readonly reason: 'unsettledBalance',
    message: string,
  ) {
    super(message)
    this.name = 'RevokeInvitationPreconditionError'
  }
}

export async function revokeInvitation(opts: {
  invitationId: string
  groupId: string
  settleBalances?: boolean
  actor: { accountId: string }
}) {
  const invitation = await prisma.groupInvitation.findUnique({
    where: { id: opts.invitationId },
  })
  if (!invitation) return null

  let hasUnsettledBalance = false
  if (invitation.ledgerParticipantId) {
    const balances = await getGroupBalances(
      opts.groupId,
      undefined,
      undefined,
      {
        includeSharedExpenses: false,
      },
    )
    hasUnsettledBalance =
      (balances[invitation.ledgerParticipantId]?.total ?? 0) !== 0
  }
  if (hasUnsettledBalance && opts.settleBalances === undefined) {
    throw new RevokeInvitationPreconditionError(
      'unsettledBalance',
      'Invitation has unsettled balances. Settle them before revoking.',
    )
  }

  const boss = await getApiBoss()
  const result = await prisma.$transaction(async (tx) => {
    // Serialize revocation against acceptance and other revokes so shared
    // pending participants cannot be relinked while we release them.
    await tx.$queryRaw`SELECT "id" FROM "GroupInvitation" WHERE "id" = ${opts.invitationId} FOR UPDATE`
    const current = await tx.groupInvitation.findUnique({
      where: { id: opts.invitationId },
      include: {
        group: { select: { scheduledDeletionAt: true, groupType: true } },
      },
    })
    if (!current) return { updated: null, settlementActivities: undefined }
    if (current.status !== GroupInvitationStatus.PENDING) {
      throw new InvitationError('Invitation is no longer pending.')
    }
    if (current.group?.scheduledDeletionAt) {
      throw new InviteForbiddenError({
        message: GROUP_PENDING_DELETION_MESSAGE,
      })
    }
    if (current.group?.groupType === GroupType.FRIEND) {
      await releasePendingSharedParticipants({
        tx,
        pendingFriendGroupId: current.groupId,
      })
    }
    let settlementActivities = undefined as
      | Awaited<
          ReturnType<typeof createSettlementExpensesForLeave>
        >['activities']
      | undefined
    if (opts.settleBalances && current.ledgerParticipantId) {
      const r = await createSettlementExpensesForLeave(
        opts.groupId,
        current.ledgerParticipantId,
        opts.actor,
        tx,
      )
      settlementActivities = r.activities
    }

    const [updated, activity] = await Promise.all([
      tx.groupInvitation.update({
        where: { id: opts.invitationId },
        data: {
          status: GroupInvitationStatus.REVOKED,
          revokedAt: new Date(),
          // A revoked shared link must never be retrievable again, even
          // from a stale client cache: drop the stored plaintext token.
          linkToken: null,
        },
      }),
      logActivity(
        opts.groupId,
        {
          type: 'INVITATION_REVOKED',
          actor: { type: 'ACCOUNT', id: opts.actor.accountId },
          subject: { type: 'INVITATION', id: opts.invitationId },
          data: buildInvitationActivityData({
            displayLabel: getInvitationDisplayName(current),
          }),
        },
        tx,
      ),
    ])

    if (current.ledgerParticipantId) {
      await tx.ledgerParticipant.update({
        where: { id: current.ledgerParticipantId },
        data: { removedAt: new Date() },
      })
      await adjustSplitPresetsForRemovedParticipant(
        current.ledgerParticipantId,
        tx,
      )
      await removeParticipantFromSubgroup(current.ledgerParticipantId, tx)
    }

    await planNotificationForActivity(tx, activity, {}, { boss })
    if (settlementActivities) {
      await Promise.all(
        settlementActivities.map((meta) =>
          planNotificationForActivity(
            tx,
            meta.activity,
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
        groupId: opts.groupId,
        actorAccountId: opts.actor.accountId,
        source: 'invitation-revocation-settlement',
        settlements: settlementActivities,
      })
    }

    return { updated, settlementActivities, activity }
  })
  return result.updated
}

export async function getRevokeInvitationPreview(opts: {
  invitationId: string
  groupId: string
}): Promise<{
  invitationEmail: string
  invitationLabel: string
  hasUnsettledBalance: boolean
}> {
  const invitation = await prisma.groupInvitation.findUnique({
    where: { id: opts.invitationId },
  })
  if (!invitation || invitation.groupId !== opts.groupId) {
    throw new Error('Invitation not found in this group')
  }

  let hasUnsettledBalance = false
  if (invitation.ledgerParticipantId) {
    const balances = await getGroupBalances(
      opts.groupId,
      undefined,
      undefined,
      {
        includeSharedExpenses: false,
      },
    )
    hasUnsettledBalance =
      (balances[invitation.ledgerParticipantId]?.total ?? 0) !== 0
  }

  return {
    invitationEmail: invitation.email,
    invitationLabel: getInvitationDisplayName(invitation),
    hasUnsettledBalance,
  }
}

/**
 * Send the invitation email to the recipient.
 *
 * Both HTML and text bodies are rendered by `renderInvitationEmail`. Returns
 * true when the email was delivered, false when delivery was skipped
 * (rate-limited, SMTP unconfigured for SSO-only instances) or failed
 * (best-effort warn). The DB row is always the source of truth: invitees can
 * claim via the in-app pending list or link invites.
 */
export async function sendInvitationEmail(opts: {
  invitationId: string
  groupId: string
  groupName: string
  inviterDisplayName: string
  inviterRole: GroupRole
  recipientEmail: string
  senderAccountId: string
  recipientIsExistingUser: boolean
  temporaryName?: string | null
  sourceProvider?: string
  sourceGroupName?: string
  expenseCount?: number
  totalAmount?: number
  currencyCode?: string | null
}): Promise<boolean> {
  // SSO-only instances run without SMTP. The DB row is the source of truth
  // (signup gate + in-app pending list), so delivery is best-effort: a
  // missing SMTP config skips quietly, other failures warn.
  if (
    !allowUserGeneratedEmail({
      senderAccountId: opts.senderAccountId,
      recipientEmail: opts.recipientEmail,
      policy: 'invitation-email',
    })
  )
    return false

  try {
    const rendered = await renderInvitationEmail(opts)
    await sendEmail({ to: opts.recipientEmail, ...rendered })
    return true
  } catch (err) {
    if (!isEmailDeliveryEnabled()) {
      console.log(
        `[invitations] skipping invitation email for ${opts.invitationId} (SMTP not configured)`,
      )
      return false
    }
    console.warn(
      `[invitations] failed to send invitation email for ${opts.invitationId}:`,
      err,
    )
    return false
  }
}

/** List pending email invitations targeted at the current account. */
export async function listPendingEmailInvitationsForAccount(
  accountEmail: string,
) {
  return prisma.groupInvitation.findMany({
    where: {
      type: GroupInvitationType.EMAIL,
      status: GroupInvitationStatus.PENDING,
      email: accountEmail.toLowerCase(),
      // Friend-typed group invitations are reconciled via the friend
      // ledger auto-accept flow (`autoAcceptPendingFriendInvitationsForAccount`)
      // so they never surface through the general "pending invitations"
      // panel.
      group: { groupType: GroupType.GROUP },
    },
    orderBy: [{ createdAt: 'desc' }],
    include: {
      group: { select: { id: true, name: true } },
      invitedBy: { select: { id: true, name: true, email: true } },
    },
  })
}

export const listPendingInvitationsForAccount =
  listPendingEmailInvitationsForAccount
