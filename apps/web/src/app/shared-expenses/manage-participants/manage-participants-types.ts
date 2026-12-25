import type { AppRouterOutput } from '@spliit/api/router'

export type ManagerState =
  AppRouterOutput['sharedExpenses']['participants']['get']
export type ManagerParticipant = ManagerState['participants'][number]
export type ManagerFriend = ManagerState['availableFriends'][number]
export type ParticipantBalance = ManagerParticipant['balance']

export type ParticipantChangePreview =
  AppRouterOutput['sharedExpenses']['participants']['prepare']['preview']
export type PreviewParticipant =
  ParticipantChangePreview['participants'][number]
export type PreviewParticipantBalance = NonNullable<
  PreviewParticipant['before']
>
export type PreviewBlocker = ParticipantChangePreview['blockers'][number]

export type PrepareParticipantsResult =
  AppRouterOutput['sharedExpenses']['participants']['prepare']

export type ConfirmParticipantsResult =
  AppRouterOutput['sharedExpenses']['participants']['confirm']

export type ParticipantTargetRef =
  | { kind: 'participant'; id: string }
  | { kind: 'friendGroup'; id: string }

export type ParticipantReallocationInstruction = {
  fromParticipantId: string
  to: ParticipantTargetRef[]
}

export type ParticipantChangeInput = {
  sharedExpenseId: string
  expectedVersion: number | null
  addFriendGroupIds: string[]
  removeParticipantIds: string[]
  reallocation: {
    paidBy: ParticipantReallocationInstruction[]
    paidFor: ParticipantReallocationInstruction[]
    includeAddedInPaidFor: boolean
  }
}

export type ParticipantTargetKey =
  | `participant:${string}`
  | `friendGroup:${string}`

export type TargetOption = {
  key: ParticipantTargetKey
  id: string
  name: string
  pending: boolean
  image: string | null
  accountId: string | null
}

export type TargetSelections = Record<
  string,
  { paidBy: string[]; paidFor: string[] }
>

export function targetKeyForParticipant(
  participantId: string,
): ParticipantTargetKey {
  return `participant:${participantId}`
}

export function targetKeyForFriendGroup(
  friendGroupId: string,
): ParticipantTargetKey {
  return `friendGroup:${friendGroupId}`
}

export function parseTargetKey(key: string): ParticipantTargetRef | null {
  if (key.startsWith('participant:')) {
    return { kind: 'participant', id: key.slice('participant:'.length) }
  }
  if (key.startsWith('friendGroup:')) {
    return { kind: 'friendGroup', id: key.slice('friendGroup:'.length) }
  }
  return null
}

export function targetOptionsFor(args: {
  state: ManagerState
  removeIds: ReadonlySet<string>
  addGroupIds: ReadonlySet<string>
}): TargetOption[] {
  const remaining: TargetOption[] = args.state.participants
    .filter((participant) => !args.removeIds.has(participant.id))
    .map((participant) => ({
      key: targetKeyForParticipant(participant.id),
      id: participant.id,
      name: participant.name,
      pending: participant.pending,
      image: participant.image,
      accountId: participant.accountId,
    }))
  const added: TargetOption[] = args.state.availableFriends
    .filter(
      (friend) =>
        !friend.alreadyParticipant &&
        args.addGroupIds.has(friend.friendGroupId),
    )
    .map((friend) => ({
      key: targetKeyForFriendGroup(friend.friendGroupId),
      id: friend.friendGroupId,
      name: friend.name,
      pending: friend.pending,
      image: friend.image,
      accountId: friend.accountId,
    }))
  return [...remaining, ...added]
}

export function buildParticipantChangeInput(args: {
  state: ManagerState
  removeIds: ReadonlySet<string>
  addGroupIds: ReadonlySet<string>
  targets: TargetSelections
  includeAddedInPaidFor: boolean
}): ParticipantChangeInput {
  const removeParticipantIds = args.state.participants
    .filter((participant) => args.removeIds.has(participant.id))
    .map((participant) => participant.id)
  const addFriendGroupIds = args.state.availableFriends
    .filter(
      (friend) =>
        !friend.alreadyParticipant &&
        args.addGroupIds.has(friend.friendGroupId),
    )
    .map((friend) => friend.friendGroupId)
  const optionKeys = new Set<string>(
    targetOptionsFor(args).map((option) => option.key),
  )
  const toRefs = (keys: string[] | undefined): ParticipantTargetRef[] => {
    const refs: ParticipantTargetRef[] = []
    for (const key of keys ?? []) {
      if (!optionKeys.has(key)) continue
      const ref = parseTargetKey(key)
      if (ref) refs.push(ref)
    }
    return refs
  }
  const removedParticipants = args.state.participants.filter((participant) =>
    args.removeIds.has(participant.id),
  )
  const paidBy: ParticipantReallocationInstruction[] = []
  const paidFor: ParticipantReallocationInstruction[] = []
  for (const participant of removedParticipants) {
    const selection = args.targets[participant.id]
    if (participant.requiresPaidByReallocation) {
      const to = toRefs(selection?.paidBy)
      if (to.length > 0) {
        paidBy.push({ fromParticipantId: participant.id, to })
      }
    }
    if (participant.requiresPaidForReallocation) {
      const to = toRefs(selection?.paidFor)
      if (to.length > 0) {
        paidFor.push({ fromParticipantId: participant.id, to })
      }
    }
  }
  return {
    sharedExpenseId: args.state.sharedExpenseId,
    expectedVersion: args.state.version,
    addFriendGroupIds,
    removeParticipantIds,
    reallocation: {
      paidBy,
      paidFor,
      includeAddedInPaidFor:
        addFriendGroupIds.length > 0 &&
        !args.state.isDraft &&
        args.includeAddedInPaidFor,
    },
  }
}

export function participantChangeKey(input: ParticipantChangeInput): string {
  return JSON.stringify(input)
}
