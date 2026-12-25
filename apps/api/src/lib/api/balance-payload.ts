import type { Prisma, PrismaClient } from '@spliit/db'
import {
  getBalances,
  getCurrencyBalanceSummaries,
  getDirectSettlements,
  getDirectSettlementsByCurrency,
  getPublicBalances,
  getSuggestedSettlements,
  type BalanceExpense,
} from '@spliit/domain'
import {
  getIndividualSettlementPlan,
  getSubgroupSettlementPlan,
} from '@spliit/domain/subgroup-settlements'

import type { ListBalancesOutput } from '../../trpc/outputs/balances'
import {
  participantDisplayNameSelect,
  type ParticipantDisplayName,
} from './selects/participant-display-name'
import { mapSubgroup, subgroupWithMembersSelect } from './subgroups'

type BalancePayloadClient = Prisma.TransactionClient | PrismaClient

export type BuildBalancePayloadArgs = {
  client: BalancePayloadClient
  group: { id: string; subgroupsEnabled: boolean }
  ledger: { currencyCode: string | null }
  expenses: BalanceExpense[]
  resolveParticipantName: (participant: ParticipantDisplayName) => string
}

/**
 * Shared canonical balances payload used by both the live balances read and
 * offline snapshots. Keeps balance math, direct pairwise legs, subgroup
 * settlement plans, native-currency summaries, and participant projection in
 * one place so live and offline responses cannot drift.
 */
export async function buildBalancePayload({
  client,
  group,
  ledger,
  expenses,
  resolveParticipantName,
}: BuildBalancePayloadArgs): Promise<ListBalancesOutput> {
  const participantIds = Array.from(
    new Set(
      expenses.flatMap((expense) =>
        [...expense.paidByList, ...expense.paidFor].map(
          (share) => share.participant.id,
        ),
      ),
    ),
  )
  const participants =
    participantIds.length === 0
      ? []
      : await client.ledgerParticipant.findMany({
          where: { id: { in: participantIds } },
          // A participant can have older accepted/revoked invitations. For
          // the live balances screen, prefer the current pending invite so
          // its temporary name remains visible before acceptance.
          select: participantDisplayNameSelect({
            pendingInvitationsOnly: true,
          }),
        })
  const balances = getBalances(expenses)
  const globalSuggestedSettlements = getSuggestedSettlements(balances)
  const publicBalances = getPublicBalances(globalSuggestedSettlements)
  const subgroupRows = group.subgroupsEnabled
    ? ((await client.subgroup.findMany({
        where: { groupId: group.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: subgroupWithMembersSelect,
      })) ?? [])
    : []
  const subgroupDefinitions = subgroupRows.map(mapSubgroup)
  const settlementParticipantIds = [
    ...new Set([
      ...participantIds,
      ...subgroupDefinitions.flatMap((subgroup) => subgroup.participantIds),
    ]),
  ]
  const subgroupSettlement = getSubgroupSettlementPlan(
    balances,
    settlementParticipantIds,
    subgroupDefinitions.map((subgroup) => ({
      id: subgroup.id,
      name: subgroup.name,
      memberIds: subgroup.participantIds,
    })),
  )
  const individualSettlement = getIndividualSettlementPlan(
    balances,
    subgroupDefinitions.map((subgroup) => ({
      id: subgroup.id,
      name: subgroup.name,
      memberIds: subgroup.participantIds,
    })),
    settlementParticipantIds,
  )
  const directSettlements = getDirectSettlements(expenses)
  const directSettlementsByCurrency = getDirectSettlementsByCurrency(
    expenses,
    ledger.currencyCode,
  )
  const currencyBalances = getCurrencyBalanceSummaries(
    expenses,
    ledger.currencyCode,
  ).map((summary) => ({
    ...summary,
    directSettlements: directSettlementsByCurrency[summary.currencyCode] ?? [],
  }))

  // Soft-removed participants stay in expense history (and thus in balance
  // math) but are excluded from groups.get.participants. Surface them here
  // so the balances UI can label settlement counterparties correctly.
  const publicParticipants = participants.map((participant) => ({
    id: participant.id,
    name: resolveParticipantName(participant),
    removed: participant.removedAt != null,
  }))

  return {
    balances: publicBalances,
    // Keep the root field aligned with the individual settlement
    // projection. Consumers that need subgroup-unit legs should use the
    // structured `settlement` payload below.
    suggestedSettlements: individualSettlement.suggestedSettlements,
    directSettlements,
    currencyBalances,
    participants: publicParticipants,
    settlement: {
      subgroup: subgroupSettlement,
      individual: individualSettlement,
    },
  }
}
