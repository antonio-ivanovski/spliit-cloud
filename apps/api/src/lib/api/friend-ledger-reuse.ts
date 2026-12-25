import {
  GroupMemberStatus,
  GroupType,
  type Prisma,
  type PrismaClient,
} from '@spliit/db'

export type FriendLedgerLifecycleClient =
  | Prisma.TransactionClient
  | PrismaClient

/**
 * Restore a settled FRIEND ledger archived by the deletion lifecycle when its
 * pair is legitimately reused. Keeping the same ledger preserves the historical
 * shared obligations and their native settlements, so old debts cannot be
 * projected onto a fresh empty ledger.
 *
 * This module intentionally has no runtime dependency on friends/balances/
 * shared-expenses modules so `friends.ts` can import it without a circular
 * module graph.
 */
export async function restoreArchivedFriendLedgerOnReuse(args: {
  client: FriendLedgerLifecycleClient
  groupId: string
  /**
   * The account requesting reuse. When supplied, restoration is allowed only
   * while this account still has an ACTIVE membership in the group.
   */
  callerAccountId?: string
}): Promise<{ groupId: string; restored: boolean } | null> {
  const group = await args.client.group.findUnique({
    where: { id: args.groupId },
    select: {
      id: true,
      groupType: true,
      archived: true,
      scheduledDeletionAt: true,
      friendPairKey: true,
      members: {
        where: { status: GroupMemberStatus.ACTIVE },
        select: { accountId: true },
      },
    },
  })
  if (!group) return null
  if (group.groupType !== GroupType.FRIEND || !group.archived) {
    return { groupId: group.id, restored: false }
  }
  // Never revive a group that is still pending its scheduled deletion.
  if (group.scheduledDeletionAt != null) {
    return { groupId: group.id, restored: false }
  }

  const activeAccountIds = new Set(
    group.members.map((member) => member.accountId),
  )
  if (activeAccountIds.size === 0) {
    // Account erasure can leave an archived history carrier with zero active
    // members. It must not be silently reattached to a later request.
    return { groupId: group.id, restored: false }
  }
  if (args.callerAccountId && !activeAccountIds.has(args.callerAccountId)) {
    return { groupId: group.id, restored: false }
  }

  const pairAccounts = (group.friendPairKey ?? '')
    .split(':')
    .map((id) => id.trim())
    .filter(Boolean)
  if (group.friendPairKey != null) {
    if (
      pairAccounts.length !== 2 ||
      pairAccounts[0] === pairAccounts[1] ||
      !pairAccounts.every((accountId) => activeAccountIds.has(accountId))
    ) {
      // A deleted or departed peer would otherwise be resurrected into the
      // active pair. The stored key format is the canonical sorted
      // "accountAId:accountBId" pair; only reuse it while both memberships are
      // still active.
      return { groupId: group.id, restored: false }
    }
  }

  // Membership checks are part of the atomic UPDATE predicate instead of
  // relying on a `SELECT ... FOR UPDATE` row lock. A lock is a no-op when the
  // helper runs on the global client (autocommit), so concurrent membership
  // removal or deletion scheduling must make the UPDATE match zero rows.
  const requiredAccountIds = new Set<string>()
  if (args.callerAccountId) requiredAccountIds.add(args.callerAccountId)
  if (pairAccounts.length === 2) {
    for (const accountId of pairAccounts) requiredAccountIds.add(accountId)
  }
  const membershipConditions: Prisma.GroupWhereInput[] = [
    ...requiredAccountIds,
  ].map((accountId) => ({
    members: {
      some: {
        accountId,
        status: GroupMemberStatus.ACTIVE,
      },
    },
  }))
  if (membershipConditions.length === 0) {
    membershipConditions.push({
      members: { some: { status: GroupMemberStatus.ACTIVE } },
    })
  }

  const restored = await args.client.group.updateMany({
    where: {
      id: group.id,
      groupType: GroupType.FRIEND,
      archived: true,
      scheduledDeletionAt: null,
      AND: membershipConditions,
    },
    data: { archived: false },
  })
  return { groupId: group.id, restored: restored.count > 0 }
}
