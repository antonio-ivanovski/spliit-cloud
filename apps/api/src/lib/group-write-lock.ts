import { TRPCError } from '@trpc/server'

export const GROUP_PENDING_DELETION_MESSAGE =
  'This group is pending deletion and cannot be modified'

export type GroupPendingDeletionState = {
  scheduledDeletionAt?: Date | string | null
}

export type GroupReadOnlyState = GroupPendingDeletionState & {
  archived: boolean
}

/** A group is frozen for writes while its grace-period deletion is scheduled. */
export function isGroupPendingDeletion(
  group: GroupPendingDeletionState | null | undefined,
): boolean {
  return group?.scheduledDeletionAt != null
}

/** Archived and pending-deletion groups expose the same read-only behavior. */
export function isGroupReadOnly(
  group: GroupReadOnlyState | null | undefined,
): boolean {
  return Boolean(group && (group.archived || isGroupPendingDeletion(group)))
}

export function assertGroupNotPendingDeletion(
  group: GroupPendingDeletionState | null | undefined,
  message: string = GROUP_PENDING_DELETION_MESSAGE,
): void {
  if (!isGroupPendingDeletion(group)) return
  throw new TRPCError({ code: 'FORBIDDEN', message })
}
