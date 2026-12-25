import type { Prisma } from '@spliit/db'
import {
  getBalances,
  getCurrencyBalanceSummaries,
  getPublicBalances,
  getSuggestedSettlements,
} from '@spliit/domain'
import {
  NotificationSnapshotVersion,
  emailTargetKey,
} from '@spliit/domain/notification-delivery'
import { NotificationChannel } from '@spliit/domain/notifications'
import {
  JOB_NAMES,
  bossTransactionDb,
  insertJobs,
  type SpliitBoss,
} from '@spliit/jobs'

import { getApiBoss } from '../api/boss'
import { getGroupBalanceExpenses } from '../api/expenses/queries'
import { toBalanceExpense } from '../api/selects/balance-expense'
import { participantDisplayNameSelect } from '../api/selects/participant-display-name'
import { randomId } from '../api/shared'
import { getWebBaseUrl } from '../auth/urls'
import {
  getPlaceholderEmailDisplayName,
  isPlaceholderEmail,
} from '../invitations/display'
import {
  GROUP_DELETION_CATEGORY,
  deliverySnapshotV1Schema,
} from './delivery-snapshot'
import { resolveGroupDisplayName } from './expense-notification-shared'

export type GroupDeletionNotificationEvent =
  | 'scheduled'
  | 'cancelled'
  | 'deleted'
  | 'archived'

export type PlanGroupDeletionNotificationsArgs = {
  groupId: string
  actorAccountId: string | null
  event: GroupDeletionNotificationEvent
  scheduledDeletionAt: Date
  /**
   * True for the settled FRIEND-ledger lifecycle where the deadline archives
   * the ledger instead of permanently deleting it.
   */
  archive?: boolean
}

type GroupDeletionBalanceEntry = {
  name: string
  netBalance: number
  accountId: string | null
}

type GroupDeletionCurrencyBalance = {
  currencyCode: string | null
  currency: string | null
  entries: GroupDeletionBalanceEntry[]
}

type GroupDeletionBalances = {
  currencyCode: string | null
  currency: string | null
  entries: GroupDeletionBalanceEntry[]
  currencyBalances: GroupDeletionCurrencyBalance[] | null
}

type DraftDelivery = {
  id: string
  eventKey: string
  activityId: null
  recipientAccountId: string
  category: string
  channel: string
  targetKey: string
  pushSubscriptionId: null
  snapshotVersion: number
  snapshot: Prisma.InputJsonValue
  status: string
  sentAt?: Date
  terminalAt?: Date
}

function groupDeletionEventKey(
  groupId: string,
  event: GroupDeletionNotificationEvent,
  scheduledDeletionAt: Date,
): string {
  return `group-deletion:${groupId}:${event}:${scheduledDeletionAt.toISOString()}`
}

function compareBalanceEntries(
  a: GroupDeletionBalanceEntry,
  b: GroupDeletionBalanceEntry,
): number {
  const rank = (net: number) => (net > 0 ? 0 : net < 0 ? 1 : 2)
  const rankDiff = rank(a.netBalance) - rank(b.netBalance)
  if (rankDiff !== 0) return rankDiff
  if (a.name < b.name) return -1
  if (a.name > b.name) return 1
  return 0
}

function isEmailLike(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
}

/**
 * Privacy-safe label for a ledger participant that may not be a member: active
 * account name -> invitation temporary name -> short placeholder label ->
 * non-email-like display name -> generic fallback. Raw invitation emails and
 * email-looking display names never enter a snapshot.
 */
function safeParticipantLabel(participant: {
  displayName?: string | null
  groupMember?: { account?: { name?: string | null } | null } | null
  invitations?: Array<{
    email?: string | null
    temporaryName?: string | null
  }> | null
}): string {
  const accountName = participant.groupMember?.account?.name?.trim()
  if (accountName) return accountName
  const invitation = participant.invitations?.[0]
  const temporaryName = invitation?.temporaryName?.trim()
  if (temporaryName) return temporaryName
  const placeholderLabel = getPlaceholderEmailDisplayName(invitation?.email)
  if (placeholderLabel) return placeholderLabel
  const displayName = participant.displayName?.trim()
  if (displayName && !isEmailLike(displayName)) return displayName
  return 'Participant'
}

async function loadGroupDeletionBalances(
  tx: Prisma.TransactionClient,
  args: {
    groupId: string
    ledgerId: string
    currencyCode: string | null
    currency: string | null
    activeMembers: Array<{
      accountId: string
      name: string
      ledgerParticipantId: string | null
    }>
  },
): Promise<GroupDeletionBalances> {
  const expenseRows = await getGroupBalanceExpenses(
    args.groupId,
    args.ledgerId,
    tx,
  )
  const expenses = expenseRows.map(toBalanceExpense)
  const balances = getPublicBalances(
    getSuggestedSettlements(getBalances(expenses)),
  )
  const currencySummaries = getCurrencyBalanceSummaries(
    expenses,
    args.currencyCode,
  )
  const baseCurrencyCode = args.currencyCode ?? null

  const participantIds = new Set<string>()
  for (const [participantId, entry] of Object.entries(balances)) {
    if (entry.total !== 0) participantIds.add(participantId)
  }
  for (const summary of currencySummaries) {
    for (const [participantId, entry] of Object.entries(summary.balances)) {
      if (entry.total !== 0) participantIds.add(participantId)
    }
  }
  const participantRows =
    participantIds.size > 0
      ? await tx.ledgerParticipant.findMany({
          where: { id: { in: [...participantIds] } },
          select: participantDisplayNameSelect({
            pendingInvitationsOnly: true,
          }),
        })
      : []
  const participantById = new Map(
    participantRows.map((participant) => [participant.id, participant]),
  )
  const activeMemberByParticipantId = new Map(
    args.activeMembers.flatMap((member) =>
      member.ledgerParticipantId
        ? [[member.ledgerParticipantId, member] as const]
        : [],
    ),
  )

  const labelFor = (participantId: string): string => {
    const participant = participantById.get(participantId)
    if (participant) return safeParticipantLabel(participant)
    const activeMember = activeMemberByParticipantId.get(participantId)
    if (activeMember) {
      return activeMember.name.trim() || 'Participant'
    }
    return 'Participant'
  }
  const accountIdFor = (participantId: string): string | null => {
    const participant = participantById.get(participantId)
    return (
      participant?.groupMember?.account?.id ??
      activeMemberByParticipantId.get(participantId)?.accountId ??
      null
    )
  }

  const entries: GroupDeletionBalanceEntry[] = []
  const seenParticipantIds = new Set<string>()
  for (const member of args.activeMembers) {
    const participantId = member.ledgerParticipantId
    if (participantId) {
      if (seenParticipantIds.has(participantId)) continue
      seenParticipantIds.add(participantId)
    }
    const netBalance = participantId ? (balances[participantId]?.total ?? 0) : 0
    entries.push({
      name: member.name.trim() || 'Participant',
      netBalance,
      accountId: member.accountId,
    })
  }

  for (const [participantId, balance] of Object.entries(balances)) {
    if (seenParticipantIds.has(participantId)) continue
    if (balance.total === 0) continue
    entries.push({
      name: labelFor(participantId),
      netBalance: balance.total,
      accountId: accountIdFor(participantId),
    })
  }
  entries.sort(compareBalanceEntries)

  const currencyBalances: GroupDeletionCurrencyBalance[] = []
  for (const summary of currencySummaries) {
    const currencyCode =
      summary.currencyCode === '' ? baseCurrencyCode : summary.currencyCode
    const bucketEntries = Object.entries(summary.balances)
      .filter(([, balance]) => balance.total !== 0)
      .map(([participantId, balance]) => ({
        name: labelFor(participantId),
        netBalance: balance.total,
        accountId: accountIdFor(participantId),
      }))
    if (bucketEntries.length === 0) continue
    bucketEntries.sort(compareBalanceEntries)
    const isBase = currencyCode === baseCurrencyCode
    currencyBalances.push({
      currencyCode,
      currency: isBase ? args.currency : null,
      entries: bucketEntries,
    })
  }
  const isBaseBucket = (bucket: GroupDeletionCurrencyBalance) =>
    bucket.currencyCode === baseCurrencyCode
  const attachCurrencyBalances =
    currencyBalances.length > 0 &&
    (currencySummaries.length > 1 ||
      currencyBalances.some((bucket) => !isBaseBucket(bucket)))

  return {
    currencyCode: args.currencyCode,
    currency: args.currency,
    entries,
    currencyBalances: attachCurrencyBalances ? currencyBalances : null,
  }
}

/**
 * Plan durable group-deletion lifecycle notices inside the caller's
 * transaction:
 *
 * - `scheduled`: emails active members with a real verified address. Carries the
 *   frozen participant net balances, deadline, group link, and export
 *   guidance.
 * - `cancelled`: emails active members plus writes an IN_APP SENT outcome row for
 *   every active member (including anonymous accounts).
 * - `deleted`: final balance email plus the same IN_APP outcome row. Must run
 *   before the group row is removed; delivery rows have no group FK, and the
 *   snapshot carries everything the sender needs.
 * - `archived`: final balance email plus IN_APP outcome for ledgers preserved by
 *   the group-deletion lifecycle. Carries `archive: true`; scheduled and
 *   cancelled milestones use the same flag to keep every notice aligned.
 *
 * Email rows are persisted PENDING and, when a queue is available, atomically
 * enqueued for delivery in the same transaction. IN_APP rows are terminal and
 * never enqueued. Preferences and unsubscribe metadata are intentionally
 * bypassed: these are mandatory lifecycle notices.
 */
export async function planGroupDeletionNotifications(
  tx: Prisma.TransactionClient,
  args: PlanGroupDeletionNotificationsArgs,
  options?: { boss?: SpliitBoss | null },
): Promise<string[]> {
  const { groupId, actorAccountId, event, scheduledDeletionAt } = args
  const archive = args.archive === true || event === 'archived'
  const group = await tx.group.findUnique({
    where: { id: groupId },
    select: {
      id: true,
      name: true,
      groupType: true,
      ledgerId: true,
      ledger: { select: { currencyCode: true, currency: true } },
      members: {
        where: { status: 'ACTIVE' },
        select: {
          accountId: true,
          account: {
            select: {
              id: true,
              name: true,
              email: true,
              emailVerified: true,
              isAnonymous: true,
              preference: { select: { locale: true, timeZone: true } },
            },
          },
          ledgerParticipant: { select: { id: true } },
        },
      },
      invitations: {
        where: { status: 'PENDING' },
        select: { temporaryName: true },
        take: 1,
        orderBy: { createdAt: 'desc' },
      },
    },
  })
  if (!group) return []

  const activeMembers = (group.members ?? []).filter((member) => member.account)

  const groupType = String(group.groupType)
  const isFriendLedger = groupType === 'FRIEND'
  const displayMembers = activeMembers.map((member) => ({
    account: { id: member.accountId, name: member.account.name },
  }))
  const pendingTemporaryName =
    group.invitations?.[0]?.temporaryName ?? undefined
  const pendingTemporaryNameTrimmed = pendingTemporaryName?.trim() || undefined

  let actorSnapshot: {
    id: string
    name: string
    type: 'ACCOUNT'
  } | null = null
  if (actorAccountId) {
    const activeActor =
      activeMembers.find((member) => member.accountId === actorAccountId)
        ?.account ?? null
    let actorExists = Boolean(activeActor)
    let actorName = activeActor?.name?.trim() ?? ''
    if (!actorExists || !actorName) {
      const actorRow = await tx.user.findUnique({
        where: { id: actorAccountId },
        select: { name: true },
      })
      if (actorRow) {
        actorExists = true
        actorName = actorName || actorRow.name?.trim() || ''
      }
    }
    if (actorExists) {
      actorSnapshot = {
        id: actorAccountId,
        name: actorName || 'Someone',
        type: 'ACCOUNT',
      }
    }
  }

  const balances: GroupDeletionBalances | null =
    event === 'cancelled'
      ? null
      : await loadGroupDeletionBalances(tx, {
          groupId: group.id,
          ledgerId: group.ledgerId,
          currencyCode: group.ledger?.currencyCode ?? null,
          currency: group.ledger?.currency ?? null,
          activeMembers: activeMembers.map((member) => ({
            accountId: member.accountId,
            name: member.account.name ?? '',
            ledgerParticipantId: member.ledgerParticipant?.id ?? null,
          })),
        })

  const occurredAt = new Date()
  const scheduledDeletionAtIso = scheduledDeletionAt.toISOString()
  const eventKey = groupDeletionEventKey(groupId, event, scheduledDeletionAt)
  const baseUrl = getWebBaseUrl()
  const groupLink = `${baseUrl}/groups/${groupId}`
  const link = event === 'deleted' && !archive ? `${baseUrl}/groups` : groupLink

  const drafts: DraftDelivery[] = []
  for (const member of activeMembers) {
    const recipientAccountId = member.accountId
    const groupDisplayName = resolveGroupDisplayName(
      groupType,
      group.name,
      displayMembers,
      recipientAccountId,
      pendingTemporaryName,
    )
    const friendName = isFriendLedger
      ? (activeMembers
          .filter((member) => member.accountId !== recipientAccountId)
          .map((member) => member.account.name?.trim())
          .find((name): name is string => Boolean(name)) ??
        pendingTemporaryNameTrimmed)
      : undefined

    const email = member.account.email?.trim() ?? ''
    if (
      email.length > 0 &&
      !member.account.isAnonymous &&
      member.account.emailVerified &&
      !isPlaceholderEmail(email)
    ) {
      const snapshot = deliverySnapshotV1Schema.parse({
        version: NotificationSnapshotVersion.V1,
        kind: 'group_deletion',
        category: GROUP_DELETION_CATEGORY,
        occurredAt: occurredAt.toISOString(),
        actor: actorSnapshot,
        recipient: {
          accountId: recipientAccountId,
          displayName: member.account.name ?? '',
          ...(member.account.preference?.locale
            ? { locale: member.account.preference.locale }
            : {}),
          ...(member.account.preference?.timeZone
            ? { timeZone: member.account.preference.timeZone }
            : {}),
        },
        group: {
          id: group.id,
          name: group.name,
          type: String(group.groupType),
          displayName: groupDisplayName,
          memberCount: activeMembers.length,
        },
        link,
        event,
        ...(archive ? { archive: true } : {}),
        scheduledDeletionAt: scheduledDeletionAtIso,
        ...(balances
          ? {
              balances: {
                currencyCode: balances.currencyCode,
                ...(balances.currency ? { currency: balances.currency } : {}),
                participants: balances.entries.map((entry) => ({
                  name: entry.name,
                  netBalance: entry.netBalance,
                  ...(entry.accountId === recipientAccountId
                    ? { isSelf: true }
                    : {}),
                })),
              },
              ...(balances.currencyBalances
                ? {
                    currencyBalances: balances.currencyBalances.map(
                      (bucket) => ({
                        currencyCode: bucket.currencyCode,
                        ...(bucket.currency
                          ? { currency: bucket.currency }
                          : {}),
                        participants: bucket.entries.map((entry) => ({
                          name: entry.name,
                          netBalance: entry.netBalance,
                          ...(entry.accountId === recipientAccountId
                            ? { isSelf: true }
                            : {}),
                        })),
                      }),
                    ),
                  }
                : {}),
            }
          : {}),
      })
      drafts.push({
        id: randomId(),
        eventKey,
        activityId: null,
        recipientAccountId,
        category: GROUP_DELETION_CATEGORY,
        channel: NotificationChannel.EMAIL,
        targetKey: emailTargetKey(recipientAccountId),
        pushSubscriptionId: null,
        snapshotVersion: NotificationSnapshotVersion.V1,
        snapshot: snapshot as unknown as Prisma.InputJsonValue,
        status: 'PENDING',
      })
    }

    if (event !== 'scheduled') {
      drafts.push({
        id: randomId(),
        eventKey,
        activityId: null,
        recipientAccountId,
        category: GROUP_DELETION_CATEGORY,
        channel: 'IN_APP',
        targetKey: emailTargetKey(recipientAccountId),
        pushSubscriptionId: null,
        snapshotVersion: NotificationSnapshotVersion.V1,
        snapshot: {
          event,
          groupId: group.id,
          groupName: groupDisplayName,
          groupType,
          ...(friendName ? { friendName } : {}),
          ...(archive ? { archive: true } : {}),
        } as Prisma.InputJsonValue,
        status: 'SENT',
        sentAt: occurredAt,
        terminalAt: occurredAt,
      })
    }
  }

  if (drafts.length === 0) return []

  await tx.notificationDelivery.createMany({
    data: drafts,
    skipDuplicates: true,
  })

  const emailDrafts = drafts.filter(
    (draft) => draft.channel === NotificationChannel.EMAIL,
  )
  if (emailDrafts.length === 0) return []

  const persisted = await tx.notificationDelivery.findMany({
    where: {
      eventKey,
      channel: NotificationChannel.EMAIL,
      recipientAccountId: {
        in: [...new Set(emailDrafts.map((draft) => draft.recipientAccountId))],
      },
    },
    select: { id: true },
  })
  const persistedIds = new Set(persisted.map((row) => row.id))
  const newIds = emailDrafts
    .map((draft) => draft.id)
    .filter((id) => persistedIds.has(id))

  if (newIds.length > 0) {
    const boss =
      options?.boss !== undefined
        ? options.boss
        : await getApiBoss().catch((error: unknown) => {
            console.warn(
              '[notifications] failed to start queue for group deletion notices; reconciliation will enqueue them:',
              error,
            )
            return null
          })
    if (boss) {
      await insertJobs(
        boss,
        JOB_NAMES.NOTIFICATION_DELIVER,
        newIds.map((deliveryId) => ({ deliveryId })),
        { db: bossTransactionDb(tx) },
      )
    }
  }

  return newIds
}
