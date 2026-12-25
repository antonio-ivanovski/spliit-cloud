import {
  mergeSharedExpenseFxCurrencies,
  sharedExpenseFxParticipantAccountId,
  type SharedExpenseFxCurrency,
  type SharedExpenseFxParticipant,
} from './types'

export type SharedExpenseFxFriendLedger = {
  friendGroupId: string
  accountId: string | null
  currency: string
  currencyCode: string | null
  pending: boolean
}

export type SharedExpenseFxFriendDestinationMatch = {
  /**
   * Currencies of friend ledgers that correspond to this expense's
   * participants.
   */
  relevantDestinations: SharedExpenseFxCurrency[]
  /**
   * Matched currencies first, then every other friend currency, for picker
   * ranking.
   */
  recommendedCodes: string[]
}

/**
 * Map the creator's shareable friend ledgers onto the shared expense's
 * participants. Active participants match by account id; pending invitees match
 * by their pending friend-group id. This gives provider-outage fallbacks real
 * ledger currencies without waiting for `previewFx` to resolve destinations.
 */
export function matchSharedExpenseFxFriendDestinations(args: {
  friends: readonly SharedExpenseFxFriendLedger[]
  participants: readonly SharedExpenseFxParticipant[]
}): SharedExpenseFxFriendDestinationMatch {
  const accountIds = new Set<string>()
  const pendingFriendGroupIds = new Set<string>()
  for (const participant of args.participants) {
    if (participant.removed === true) continue
    const accountId = sharedExpenseFxParticipantAccountId(participant)
    if (accountId) accountIds.add(accountId)
    if (participant.pendingFriendGroupId) {
      pendingFriendGroupIds.add(participant.pendingFriendGroupId)
    }
  }

  const matched: SharedExpenseFxFriendLedger[] = []
  for (const friend of args.friends) {
    const matchesActive =
      friend.accountId != null && accountIds.has(friend.accountId)
    const matchesPending =
      pendingFriendGroupIds.has(friend.friendGroupId) &&
      (friend.pending || friend.accountId == null)
    if (matchesActive || matchesPending) matched.push(friend)
  }

  const relevantDestinations = mergeSharedExpenseFxCurrencies(
    matched.map((friend) => ({
      currency: friend.currency,
      currencyCode: friend.currencyCode,
    })),
  )

  const recommendedCodes: string[] = []
  for (const friend of [...matched, ...args.friends]) {
    if (
      !friend.currencyCode ||
      recommendedCodes.includes(friend.currencyCode)
    ) {
      continue
    }
    recommendedCodes.push(friend.currencyCode)
  }

  return { relevantDestinations, recommendedCodes }
}
