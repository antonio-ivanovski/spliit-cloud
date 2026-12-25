import {
  bumpGroupOfflineRevisions,
  lockSharedExpense,
  type TxClient,
} from './access'

export type ReleasePendingSharedParticipantsResult = {
  sharedExpenseIds: string[]
  releasedParticipants: number
}

/**
 * Release active shared-expense participants that belong to a pending FRIEND
 * group whose invitation is being declined or revoked.
 *
 * Locked in the same invitation -> shared-expense order as acceptance so a
 * concurrent accept cannot relink these rows while decline/revoke clears them.
 * Rows are marked removed instead of deleted so shared-expense history stays
 * intact, and `pendingFriendGroupId` is cleared so a later invitation for the
 * group can never relink stale obligations. The pending group's offline
 * revision is bumped because its shared balance projection changes without a
 * trigger on the shared ledger.
 */
export async function releasePendingSharedParticipants(args: {
  tx: TxClient
  pendingFriendGroupId: string
  now?: Date
}): Promise<ReleasePendingSharedParticipantsResult> {
  const { tx, pendingFriendGroupId } = args
  const now = args.now ?? new Date()
  const initialPending = await tx.sharedExpenseParticipant.findMany({
    where: { pendingFriendGroupId, removedAt: null },
    select: { sharedExpenseId: true },
  })
  if (initialPending.length === 0) {
    return { sharedExpenseIds: [], releasedParticipants: 0 }
  }

  const sharedExpenseIds = [
    ...new Set(initialPending.map((row) => row.sharedExpenseId)),
  ].sort()
  for (const sharedExpenseId of sharedExpenseIds) {
    await lockSharedExpense(tx, sharedExpenseId)
  }

  // Re-read under the shared-expense locks: another writer may have relinked
  // or removed a row while we waited.
  const pendingAfterLock = await tx.sharedExpenseParticipant.findMany({
    where: { pendingFriendGroupId, removedAt: null },
    select: { id: true, sharedExpenseId: true, ledgerParticipantId: true },
  })
  if (pendingAfterLock.length === 0) {
    return { sharedExpenseIds: [], releasedParticipants: 0 }
  }

  const affectedSharedExpenseIds = [
    ...new Set(pendingAfterLock.map((row) => row.sharedExpenseId)),
  ].sort()
  await tx.sharedExpenseParticipant.updateMany({
    where: {
      id: { in: pendingAfterLock.map((row) => row.id) },
      pendingFriendGroupId,
      removedAt: null,
    },
    data: {
      accountId: null,
      pendingFriendGroupId: null,
      removedAt: now,
    },
  })
  await tx.ledgerParticipant.updateMany({
    where: {
      id: { in: pendingAfterLock.map((row) => row.ledgerParticipantId) },
    },
    data: { removedAt: now },
  })
  await bumpGroupOfflineRevisions(tx, [pendingFriendGroupId])
  return {
    sharedExpenseIds: affectedSharedExpenseIds,
    releasedParticipants: pendingAfterLock.length,
  }
}
