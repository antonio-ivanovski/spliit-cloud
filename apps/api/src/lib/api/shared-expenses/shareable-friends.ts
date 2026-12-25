import {
  GroupInvitationStatus,
  GroupInvitationType,
  GroupMemberStatus,
  GroupType,
} from '@spliit/db'
import type { Prisma } from '@spliit/db'

import {
  PENDING_INVITEE_FALLBACK_LABEL,
  isPlaceholderEmail,
} from '../../invitations/display'

export type ShareableFriend = {
  friendGroupId: string
  accountId: string | null
  /**
   * Public shared-expense label. Never falls back to a pending invitation's
   * real email address; explicit label/temporary names are preserved.
   */
  name: string
  /**
   * Authorized inviter-facing picker label. May fall back to the real
   * invitation email so the inviter can distinguish unlabeled invites in the
   * friend picker.
   */
  pickerName: string
  image: string | null
  currency: string
  currencyCode: string | null
  pending: boolean
}

export type ShareableFriendInvitation = {
  type: GroupInvitationType
  status: GroupInvitationStatus
  email: string
  temporaryName: string | null
  expiresAt: Date | null
  isMultiUse: boolean
  label?: string | null
}

export type ShareableFriendGroup = {
  id: string
  groupType: GroupType
  archived: boolean
  scheduledDeletionAt: Date | null
  ledger: { currency: string; currencyCode: string | null }
  members: Array<{
    accountId: string
    account: { id: string; name: string; image: string | null } | null
  }>
  invitations?: ShareableFriendInvitation[]
}

export const shareableFriendInvitationSelect = {
  id: true,
  type: true,
  status: true,
  email: true,
  temporaryName: true,
  expiresAt: true,
  isMultiUse: true,
  label: true,
  createdAt: true,
} satisfies Prisma.GroupInvitationSelect

export const shareableFriendGroupSelect = {
  id: true,
  groupType: true,
  archived: true,
  scheduledDeletionAt: true,
  ledger: { select: { currency: true, currencyCode: true } },
  members: {
    where: { status: GroupMemberStatus.ACTIVE },
    select: {
      accountId: true,
      account: { select: { id: true, name: true, image: true } },
    },
    orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
  },
  invitations: {
    where: {
      status: GroupInvitationStatus.PENDING,
      type: {
        in: [GroupInvitationType.EMAIL, GroupInvitationType.LINK],
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: shareableFriendInvitationSelect,
  },
} satisfies Prisma.GroupSelect

export function isUsablePendingFriendInvitation(
  invitation: ShareableFriendInvitation,
  now: Date = new Date(),
): boolean {
  if (invitation.status !== GroupInvitationStatus.PENDING) return false
  if (invitation.isMultiUse) return false
  if (invitation.type === GroupInvitationType.EMAIL) {
    return (
      invitation.email.trim().length > 0 &&
      !isPlaceholderEmail(invitation.email)
    )
  }
  if (invitation.type === GroupInvitationType.LINK) {
    return (
      !invitation.expiresAt || invitation.expiresAt.getTime() > now.getTime()
    )
  }
  return false
}

function explicitPendingFriendName(invitation: {
  temporaryName: string | null
  label?: string | null
}): string | null {
  const label = invitation.label?.trim()
  if (label) return label
  const temporaryName = invitation.temporaryName?.trim()
  if (temporaryName) return temporaryName
  return null
}

function pendingInvitationEmailFallback(invitation: {
  type: GroupInvitationType
  email: string
}): string | null {
  if (invitation.type !== GroupInvitationType.EMAIL) return null
  const email = invitation.email.trim()
  if (!email || isPlaceholderEmail(email)) return null
  return email
}

/**
 * Public shared-expense display label for a pending FRIEND invitation.
 * Preserves explicit link labels / temporary names, but never falls back to the
 * invitation's real email address because shared ledger rows and their
 * participants are visible beyond the inviter's friend picker.
 */
export function safePendingFriendDisplayName(invitation: {
  type: GroupInvitationType
  email: string
  temporaryName: string | null
  label?: string | null
}): string {
  return explicitPendingFriendName(invitation) ?? PENDING_INVITEE_FALLBACK_LABEL
}

/**
 * Authorized inviter-facing picker label for a pending FRIEND invitation. Keep
 * this scoped to the active member/inviter who owns the pending ledger; never
 * persist it as the shared-ledger participant display name.
 */
export function pendingFriendPickerDisplayName(invitation: {
  type: GroupInvitationType
  email: string
  temporaryName: string | null
  label?: string | null
}): string {
  return (
    explicitPendingFriendName(invitation) ??
    pendingInvitationEmailFallback(invitation) ??
    PENDING_INVITEE_FALLBACK_LABEL
  )
}

export type PendingFriendPublicDisplay = {
  name: string
  invitationEmail: string | null
}

export function pendingFriendPublicDisplay(invitation: {
  type: GroupInvitationType
  email: string
  temporaryName: string | null
  label?: string | null
}): PendingFriendPublicDisplay {
  const email = invitation.email.trim()
  return {
    name: safePendingFriendDisplayName(invitation),
    invitationEmail: email || null,
  }
}

/**
 * Resolve the public name shown for a pending participant. Explicit stored
 * labels win, but a legacy stored real-email fallback is replaced with the
 * public invitation label so old rows cannot leak the email either.
 */
export function resolvePendingFriendPublicName(
  display: PendingFriendPublicDisplay | undefined,
  storedDisplayName: string | null | undefined,
): string {
  const stored = storedDisplayName?.trim()
  const publicName = display?.name ?? PENDING_INVITEE_FALLBACK_LABEL
  if (!stored) return publicName
  if (
    display?.invitationEmail &&
    stored.toLowerCase() === display.invitationEmail.toLowerCase() &&
    publicName.toLowerCase() !== stored.toLowerCase()
  ) {
    return publicName
  }
  return stored
}

export function pickPendingFriendInvitation(
  invitations: readonly ShareableFriendInvitation[] | undefined,
  now: Date = new Date(),
): ShareableFriendInvitation | null {
  for (const invitation of invitations ?? []) {
    if (isUsablePendingFriendInvitation(invitation, now)) return invitation
  }
  return null
}

/**
 * Resolve a FRIEND group for the caller into either an active friend (two
 * active account members) or a pending friend (caller is the only active member
 * and a usable EMAIL/LINK invitation is waiting). Returns null for archived,
 * deleting, foreign, non-FRIEND, or no-longer-pending groups.
 */
export function resolveShareableFriendFromGroup(
  group: ShareableFriendGroup,
  accountId: string,
  now: Date = new Date(),
): ShareableFriend | null {
  if (group.groupType !== GroupType.FRIEND) return null
  if (group.archived || group.scheduledDeletionAt) return null
  const callerMember = group.members.find(
    (member) => member.accountId === accountId,
  )
  if (!callerMember) return null

  const currency = group.ledger.currency
  const currencyCode = group.ledger.currencyCode ?? null
  const otherMembers = group.members.filter(
    (member) => member.accountId !== accountId,
  )
  if (otherMembers.length > 0) {
    const peer = otherMembers.find((member) => member.account != null)
    if (!peer?.account) return null
    return {
      friendGroupId: group.id,
      accountId: peer.account.id,
      name: peer.account.name,
      pickerName: peer.account.name,
      image: peer.account.image ?? null,
      currency,
      currencyCode,
      pending: false,
    }
  }

  const invitation = pickPendingFriendInvitation(group.invitations, now)
  if (!invitation) return null
  return {
    friendGroupId: group.id,
    accountId: null,
    name: safePendingFriendDisplayName(invitation),
    pickerName: pendingFriendPickerDisplayName(invitation),
    image: null,
    currency,
    currencyCode,
    pending: true,
  }
}
