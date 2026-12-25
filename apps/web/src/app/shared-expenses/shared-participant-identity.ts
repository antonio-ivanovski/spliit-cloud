/**
 * Stable identity for a shared-expense participant.
 *
 * Shared expenses use a fresh participant id per expense, so ids from one
 * expense cannot be carried into another. Only account ids and authorized
 * `pendingFriendGroupId` identities are stable; names are never used to match
 * participants because two friends can share a display name.
 */
export type SharedParticipantIdentitySource = {
  id?: string
  name?: string
  accountId?: string | null
  account?: { id: string } | null
  pending?: boolean
  removed?: boolean
  pendingFriendGroupId?: string | null
}

export function sharedParticipantAccountId(
  participant: SharedParticipantIdentitySource,
): string | null {
  const accountId = participant.accountId ?? participant.account?.id ?? null
  return accountId && accountId.length > 0 ? accountId : null
}

export function sharedParticipantPendingFriendGroupId(
  participant: SharedParticipantIdentitySource,
): string | null {
  const pendingFriendGroupId = participant.pendingFriendGroupId?.trim() ?? ''
  return pendingFriendGroupId.length > 0 ? pendingFriendGroupId : null
}

/**
 * Returns null when the participant has no stable identity. Callers must fail
 * closed (skip/fail the operation) instead of guessing by display name.
 */
export function stableSharedParticipantIdentity(
  participant: SharedParticipantIdentitySource,
): string | null {
  const accountId = sharedParticipantAccountId(participant)
  if (accountId) return `account:${accountId}`
  const pendingFriendGroupId =
    sharedParticipantPendingFriendGroupId(participant)
  if (pendingFriendGroupId) return `pending:${pendingFriendGroupId}`
  return null
}

/**
 * Map source participant ids onto fresh target participant ids by stable
 * identity only. Fails closed when either side has a missing or ambiguous
 * identity, when any active source participant has no target, or when the
 * target set differs from the active source set.
 */
export function mapSharedParticipantIds(
  sourceParticipants: SharedParticipantIdentitySource[],
  targetParticipants: SharedParticipantIdentitySource[],
): Map<string, string> | null {
  const activeSource = sourceParticipants.filter(
    (
      participant,
    ): participant is SharedParticipantIdentitySource & { id: string } =>
      typeof participant.id === 'string' &&
      participant.id.length > 0 &&
      participant.removed !== true,
  )
  const activeTarget = targetParticipants.filter(
    (
      participant,
    ): participant is SharedParticipantIdentitySource & { id: string } =>
      typeof participant.id === 'string' &&
      participant.id.length > 0 &&
      participant.removed !== true,
  )
  if (activeSource.length === 0 || activeTarget.length === 0) return null

  const sourceByIdentity = new Map<string, string>()
  const seenSourceIds = new Set<string>()
  for (const source of activeSource) {
    if (seenSourceIds.has(source.id)) return null
    seenSourceIds.add(source.id)
    const identity = stableSharedParticipantIdentity(source)
    if (!identity || sourceByIdentity.has(identity)) return null
    sourceByIdentity.set(identity, source.id)
  }

  const targetByIdentity = new Map<string, string>()
  const seenTargetIds = new Set<string>()
  for (const target of activeTarget) {
    if (seenTargetIds.has(target.id)) return null
    seenTargetIds.add(target.id)
    const identity = stableSharedParticipantIdentity(target)
    if (!identity || targetByIdentity.has(identity)) return null
    targetByIdentity.set(identity, target.id)
  }

  if (sourceByIdentity.size !== targetByIdentity.size) return null
  const mapping = new Map<string, string>()
  for (const [identity, sourceId] of sourceByIdentity) {
    const targetId = targetByIdentity.get(identity)
    if (!targetId) return null
    mapping.set(sourceId, targetId)
  }
  return mapping.size === sourceByIdentity.size ? mapping : null
}
