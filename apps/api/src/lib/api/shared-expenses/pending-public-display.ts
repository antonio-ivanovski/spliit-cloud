import { GroupInvitationStatus } from '@spliit/db'

import { PENDING_INVITEE_FALLBACK_LABEL } from '../../invitations/display'
import type { SharedExpenseClient } from './access'
import {
  pendingFriendPublicDisplay,
  resolvePendingFriendPublicName,
  type PendingFriendPublicDisplay,
} from './shareable-friends'

export type PendingPublicDisplayByGroupId = ReadonlyMap<
  string,
  PendingFriendPublicDisplay
>

export function isPendingSharedParticipant(participant: {
  pendingFriendGroupId?: string | null
  accountId: string | null
  removedAt: Date | null
}): boolean {
  return (
    participant.pendingFriendGroupId != null &&
    participant.accountId == null &&
    participant.removedAt == null
  )
}

export function collectPendingFriendGroupIds(
  participants: ReadonlyArray<{ pendingFriendGroupId?: string | null }>,
): string[] {
  return [
    ...new Set(
      participants.flatMap((participant) =>
        participant.pendingFriendGroupId
          ? [participant.pendingFriendGroupId]
          : [],
      ),
    ),
  ]
}

/**
 * Load public pending-invite display data for the given FRIEND group ids.
 * Queries only PENDING invitations that materialized a ledger participant and
 * takes the deterministic first invitation per group. Callers must never emit
 * `invitationEmail`: it exists only to recognize legacy stored email
 * fallbacks.
 */
export async function loadPendingPublicDisplays(
  client: SharedExpenseClient,
  groupIds: Iterable<string>,
): Promise<Map<string, PendingFriendPublicDisplay>> {
  const ids = [...new Set(groupIds)].filter((id) => id.length > 0)
  const displayByGroupId = new Map<string, PendingFriendPublicDisplay>()
  if (ids.length === 0) return displayByGroupId

  const groups =
    (await client.group.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        invitations: {
          where: {
            status: GroupInvitationStatus.PENDING,
            ledgerParticipantId: { not: null },
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 1,
          select: {
            type: true,
            email: true,
            temporaryName: true,
            label: true,
          },
        },
      },
    })) ?? []
  for (const group of groups) {
    const invitation = group.invitations?.[0]
    if (!invitation) continue
    displayByGroupId.set(group.id, pendingFriendPublicDisplay(invitation))
  }
  return displayByGroupId
}

/**
 * Public display label for a pending participant. Preserves an accepted account
 * name or explicit pending label, but swaps a legacy stored invitation email
 * for the public pending label.
 */
export function resolvePendingPublicName(
  displayByGroupId: PendingPublicDisplayByGroupId,
  pendingFriendGroupId: string | null | undefined,
  storedDisplayName: string | null | undefined,
  accountName?: string | null,
): string {
  const acceptedName = accountName?.trim()
  if (acceptedName) return acceptedName
  const display = pendingFriendGroupId
    ? displayByGroupId.get(pendingFriendGroupId)
    : undefined
  return (
    resolvePendingFriendPublicName(display, storedDisplayName) ||
    PENDING_INVITEE_FALLBACK_LABEL
  )
}
