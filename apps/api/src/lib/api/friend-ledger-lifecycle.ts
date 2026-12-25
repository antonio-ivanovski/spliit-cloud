import { TRPCError } from '@trpc/server'

import { GroupMemberStatus, GroupType } from '@spliit/db'

import { getGroupBalances, hasUnsettledBalances } from './balances'
import type { FriendLedgerLifecycleClient } from './friend-ledger-reuse'

export {
  restoreArchivedFriendLedgerOnReuse,
  type FriendLedgerLifecycleClient,
} from './friend-ledger-reuse'

export const FRIEND_LEDGER_UNSETTLED_MESSAGE =
  'This friend ledger has unsettled shared balances. Settle them before deleting or archiving it.'

export type FriendLedgerLifecycleGroup = {
  id: string
  groupType: GroupType
  ledgerId: string
  friendPairKey?: string | null
}

export type FriendLedgerLifecycleState = {
  groupId: string
  groupType: GroupType
  ledgerId: string
  /** Canonical shared-expense history involves the ledger's account pair. */
  hasSharedHistory: boolean
  /** Current native + derived shared balances are all zero. */
  isSettled: boolean
}

/**
 * Canonical shared expenses tie a FRIEND ledger to a durable shared ledger.
 * Hard-deleting the pair ledger would drop the native settlement rows that
 * offset those shared obligations, so recreating the friend pair would
 * resurrect old debts. Detect that history from both active memberships and the
 * persisted pair key (which survives a member leaving).
 */
async function friendLedgerHasCanonicalSharedHistory(args: {
  client: FriendLedgerLifecycleClient
  group: FriendLedgerLifecycleGroup
  activeAccountIds: string[]
}): Promise<boolean> {
  const { client, group, activeAccountIds } = args

  const pairAccounts = (group.friendPairKey ?? '')
    .split(':')
    .map((id) => id.trim())
    .filter(Boolean)
  if (pairAccounts.length !== 2) {
    // A pending FRIEND group has one active inviter and an unaccepted
    // invitation whose pre-accept participant carries pendingFriendGroupId.
    if (group.friendPairKey != null || activeAccountIds.length !== 1) {
      return false
    }
    const inviterAccountId = activeAccountIds[0]!
    const pending = await client.sharedExpense.findFirst({
      where: {
        expenseId: { not: null },
        AND: [
          {
            participants: {
              some: { accountId: inviterAccountId, removedAt: null },
            },
          },
          {
            participants: {
              some: {
                pendingFriendGroupId: group.id,
                removedAt: null,
              },
            },
          },
        ],
      },
      select: { id: true },
    })
    return pending != null
  }

  const [accountA, accountB] = pairAccounts as [string, string]
  if (accountA === accountB) return false
  const history = await client.sharedExpense.findFirst({
    where: {
      expenseId: { not: null },
      AND: [
        {
          participants: {
            some: { accountId: accountA, removedAt: null },
          },
        },
        {
          participants: {
            some: { accountId: accountB, removedAt: null },
          },
        },
      ],
    },
    select: { id: true },
  })
  return history != null
}

/**
 * Classify a FRIEND ledger for safe deletion/archival. Normal groups skip the
 * shared-history check and keep their existing deletion semantics.
 */
export async function loadFriendLedgerLifecycleState(
  client: FriendLedgerLifecycleClient,
  group: FriendLedgerLifecycleGroup,
): Promise<FriendLedgerLifecycleState> {
  const base = {
    groupId: group.id,
    groupType: group.groupType,
    ledgerId: group.ledgerId,
  }
  if (group.groupType !== GroupType.FRIEND) {
    return { ...base, hasSharedHistory: false, isSettled: true }
  }

  const members = await client.groupMember.findMany({
    where: { groupId: group.id, status: GroupMemberStatus.ACTIVE },
    select: { accountId: true },
  })
  const activeAccountIds = [
    ...new Set(members.map((member) => member.accountId)),
  ]
  const hasSharedHistory = await friendLedgerHasCanonicalSharedHistory({
    client,
    group,
    activeAccountIds,
  })
  const balances = await getGroupBalances(group.id, group.ledgerId, client)
  return {
    ...base,
    hasSharedHistory,
    isSettled: !hasUnsettledBalances(balances),
  }
}

/**
 * Public deletion of a FRIEND ledger is allowed when it has no shared history
 * (the historical behavior) or when all shared/native balances are settled.
 * Settled shared-history ledgers are archived at finalization instead of
 * hard-deleted, preserving the ledger and its settlement rows.
 *
 * The forced last-member account-erasure path may archive even an unsettled
 * shared-history ledger because erasure cannot be blocked; it still never
 * creates synthetic settlement rows or reassigns debt.
 */
export async function assertFriendLedgerDeletionAllowed(args: {
  client: FriendLedgerLifecycleClient
  group: FriendLedgerLifecycleGroup
  allowUnsettled?: boolean
}): Promise<{
  state: FriendLedgerLifecycleState
  archiveOnFinalize: boolean
}> {
  const state = await loadFriendLedgerLifecycleState(args.client, args.group)
  if (
    state.groupType === GroupType.FRIEND &&
    state.hasSharedHistory &&
    !state.isSettled &&
    !args.allowUnsettled
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: FRIEND_LEDGER_UNSETTLED_MESSAGE,
    })
  }
  return {
    state,
    archiveOnFinalize:
      state.groupType === GroupType.FRIEND && state.hasSharedHistory,
  }
}
