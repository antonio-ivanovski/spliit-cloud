import type { GroupShape } from '@/app/groups/[groupId]/expenses/expense-form/default-values'
import type { AppRouterOutput } from '@spliit/api/router'

export type SharedExpenseDetails = NonNullable<
  AppRouterOutput['sharedExpenses']['get']['sharedExpense']
>

function storedExpenseParticipantIds(
  sharedExpense: SharedExpenseDetails,
): Set<string> {
  const ids = new Set<string>()
  const expense = sharedExpense.expense
  if (!expense) return ids
  for (const row of expense.paidByList) ids.add(row.ledgerParticipantId)
  for (const row of expense.paidFor) ids.add(row.ledgerParticipantId)
  for (const item of expense.items ?? []) {
    for (const row of item.paidFor) ids.add(row.ledgerParticipantId)
  }
  for (const row of expense.itemizedRemainder?.paidFor ?? []) {
    ids.add(row.ledgerParticipantId)
  }
  return ids
}

/**
 * Adapt a shared expense into the group shape consumed by `ExpenseForm`.
 *
 * Shared expenses have their own ledger and participant list, but no group
 * membership or group settings. Every field the form reads is mapped here; `id`
 * aliases the shared expense id so lookups keyed by "group" still have a stable
 * identity. Shared mode disables every group-scoped query, and `cancelLink` is
 * always supplied by the shared pages, so the aliased id is never sent to a
 * group procedure.
 *
 * Removed participants stay in the list so stored rows referencing them remain
 * visible, but `canAssign` mirrors the server rule: active account members and
 * active pending invitees are assignable, while a removed participant is only
 * usable when they are already stored on the expense's rows.
 */
export function buildSharedExpenseGroup(
  sharedExpense: SharedExpenseDetails,
): GroupShape {
  const createdAt = new Date(0)
  const storedIds = storedExpenseParticipantIds(sharedExpense)
  return {
    id: sharedExpense.id,
    name: '',
    information: null,
    archived: false,
    scheduledDeletionAt: null,
    deletionRequestedById: null,
    createdAt,
    // Shared expenses can span several friend ledgers, so no FRIEND-specific
    // group behavior applies in the form.
    groupType: 'GROUP',
    emoji: null,
    color: null,
    ledgerId: sharedExpense.ledgerId,
    friendPairKey: null,
    ledger: {
      id: sharedExpense.ledgerId,
      currency: sharedExpense.currency,
      currencyCode: sharedExpense.currencyCode,
      createdAt,
    },
    members: [],
    invitations: [],
    currency: sharedExpense.currency,
    currencyCode: sharedExpense.currencyCode,
    defaultEntryCurrencyCode: sharedExpense.currencyCode,
    defaultSettlementView: 'SIMPLIFIED',
    participants: sharedExpense.participants.map((participant) => ({
      id: participant.id,
      name: participant.name,
      account: participant.accountId
        ? {
            id: participant.accountId,
            name: participant.name,
            image: participant.image,
          }
        : null,
      pending: participant.pending,
      pendingFriendGroupId: participant.pendingFriendGroupId ?? null,
      unlinked: participant.accountId === null && !participant.pending,
      removed: participant.removed,
      canAssign:
        storedIds.has(participant.id) ||
        (!participant.removed &&
          (participant.accountId != null || participant.pending)),
    })),
  }
}
