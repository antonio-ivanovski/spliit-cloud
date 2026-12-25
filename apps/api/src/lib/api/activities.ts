import type { Activity } from '@spliit/db'
import { prisma, type Prisma } from '@spliit/db'
import {
  parseActivityData,
  type ActivityActorType,
  type ActivityData,
  type ActivitySubjectType,
  type ActivityType,
} from '@spliit/domain/activities'
import { getNotificationCategoryForActivity } from '@spliit/domain/notifications'
import type { WebhookExpenseSnapshot } from '@spliit/domain/webhooks'
import type { SpliitBoss } from '@spliit/jobs'

import { resolveParticipantDisplayName } from '../invitations/display'
import { planActivityNotificationDeliveries } from '../notifications/delivery-planner'
import {
  getDefaultActivityNotificationDispatcher,
  scheduleDefaultNotificationDispatch,
} from '../notifications/dispatcher'
import { findSharedExpenseByLedgerId } from '../notifications/shared-expense'
import type { ActivityNotificationEvent } from '../notifications/types'
import { planExpenseWebhook } from '../webhooks/planner'
import { getApiBoss } from './boss'
import { participantDisplayNameSelect } from './selects/participant-display-name'
import { randomId } from './shared'
export {
  buildExpenseActivityData,
  buildExpenseCommentActivityData,
  buildGroupActivityData,
  buildImportSummaryActivityData,
  buildInvitationActivityData,
  buildMemberActivityData,
} from './activity-payloads'

type ActivityClient = Prisma.TransactionClient | typeof prisma

export type LogActivityArgs = {
  /** Optional caller-generated id for batched writes prepared before a tx. */
  id?: string
  type: ActivityType
  actor?: { type: ActivityActorType; id: string }
  subject?: { type: ActivitySubjectType; id: string }
  data: ActivityData
  expenseCommentId?: string
  /** Opt in to notifying the actor for recurring expense creation only. */
  includeActorAsRecipient?: boolean
  /** Keep audit-only rows out of the current group feed when requested. */
  visibleInGroupFeed?: boolean
  /** Optional pre-resolved job client for shared-expense notification planning. */
  notificationBoss?: SpliitBoss | null
}

/**
 * @deprecated Use {@link planNotificationForActivity} which persists
 * NotificationDelivery rows and enqueues pg-boss jobs inside the
 * caller's transaction. Kept for backward compatibility with existing
 * integration tests.
 */
export function scheduleActivityNotification(
  activity: Activity,
  groupId: string,
  args: Omit<LogActivityArgs, 'type'> & { type: ActivityType },
): void {
  scheduleDefaultNotificationDispatch({
    activityId: activity.id,
    type: args.type,
    groupId,
    actor: args.actor ?? null,
    subject: args.subject ?? null,
    data: args.data,
    occurredAt: activity.time,
    includeActorAsRecipient: args.includeActorAsRecipient,
  })
}

export async function planNotificationForActivity(
  tx: Prisma.TransactionClient,
  activity: Activity,
  eventOverrides: Partial<Omit<ActivityNotificationEvent, 'activityId'>> = {},
  options: {
    boss: SpliitBoss | null
    webhookExpenseSnapshot?: WebhookExpenseSnapshot
    skipWebhook?: boolean
  },
): Promise<string[]> {
  const type = eventOverrides.type ?? activity.type
  if (
    !eventOverrides.notificationCategory &&
    !getNotificationCategoryForActivity(type)
  ) {
    return []
  }
  const data = eventOverrides.data ?? parseActivityData(activity.data)
  if (!data) return []
  const groupId =
    eventOverrides.groupId ??
    (
      await tx.group.findUnique({
        where: { ledgerId: activity.ledgerId },
        select: { id: true },
      })
    )?.id
  const sharedExpenseId =
    eventOverrides.sharedExpenseId ??
    (groupId
      ? undefined
      : (await findSharedExpenseByLedgerId(tx, activity.ledgerId))?.id)
  if (!groupId && sharedExpenseId) {
    const { deliveryIds } = await planSharedExpenseActivityNotification({
      tx,
      sharedExpenseId,
      activity,
      data,
      type: eventOverrides.type,
      actor: eventOverrides.actor,
      subject: eventOverrides.subject,
      boss: options.boss,
    })
    return deliveryIds
  }
  if (!groupId) {
    throw new Error('Cannot plan an activity notification without a group')
  }
  const event: ActivityNotificationEvent = {
    activityId: activity.id,
    type,
    groupId,
    actor:
      activity.actorType && activity.actorId
        ? { type: activity.actorType, id: activity.actorId }
        : null,
    subject:
      activity.subjectType && activity.subjectId
        ? { type: activity.subjectType, id: activity.subjectId }
        : null,
    data,
    occurredAt: activity.time,
    ...eventOverrides,
  }
  const webhookOperation =
    type === 'EXPENSE_CREATED' || type === 'RECURRING_EXPENSE_CREATED'
      ? 'created'
      : type === 'EXPENSE_UPDATED'
        ? 'updated'
        : type === 'EXPENSE_DELETED'
          ? 'deleted'
          : null
  if (webhookOperation && !options.skipWebhook) {
    await planExpenseWebhook({
      tx,
      boss: options.boss,
      activity,
      groupId,
      operation: webhookOperation,
      expenseSnapshot: options.webhookExpenseSnapshot,
      changedFields: data.kind === 'expense' ? (data.changedFields ?? []) : [],
    })
  }
  const deliveryIds = await planActivityNotificationDeliveries({
    event,
    tx,
    boss: options.boss,
  })
  if (deliveryIds.length > 0) {
    await getDefaultActivityNotificationDispatcher().dispatch(event)
  }
  return deliveryIds
}

/**
 * Plan and dispatch notifications for an activity that lives on a group-less
 * shared-expense ledger. Callers may provide `boss` from a pre-transaction
 * prepare step; otherwise it is resolved lazily (null when jobs are disabled).
 */
export async function planSharedExpenseActivityNotification(args: {
  tx: Prisma.TransactionClient
  sharedExpenseId: string
  activity: Pick<Activity, 'id'> &
    Partial<
      Pick<
        Activity,
        'type' | 'time' | 'actorType' | 'actorId' | 'subjectType' | 'subjectId'
      >
    >
  data: ActivityData
  /** Explicit event identity fields for callers whose create() mock omits them. */
  type?: ActivityType
  actor?: { type: ActivityActorType; id: string } | null
  subject?: { type: ActivitySubjectType; id: string } | null
  occurredAt?: Date
  boss?: SpliitBoss | null
}): Promise<{ event: ActivityNotificationEvent; deliveryIds: string[] }> {
  const type = (args.type ?? args.activity.type) as ActivityType
  const actor =
    args.actor !== undefined
      ? args.actor
      : args.activity.actorType && args.activity.actorId
        ? {
            type: args.activity.actorType as ActivityActorType,
            id: args.activity.actorId,
          }
        : null
  const subject =
    args.subject !== undefined
      ? args.subject
      : args.activity.subjectType && args.activity.subjectId
        ? {
            type: args.activity.subjectType as ActivitySubjectType,
            id: args.activity.subjectId,
          }
        : null
  const occurredAt =
    args.occurredAt ??
    (args.activity.time instanceof Date ? args.activity.time : new Date())
  const event: ActivityNotificationEvent = {
    activityId: args.activity.id,
    type,
    groupId: '',
    sharedExpenseId: args.sharedExpenseId,
    actor,
    subject,
    data: args.data,
    occurredAt,
  }
  const boss = args.boss !== undefined ? args.boss : await getApiBoss()
  const deliveryIds = await planActivityNotificationDeliveries({
    event,
    tx: args.tx,
    boss,
  })
  if (deliveryIds.length > 0) {
    await getDefaultActivityNotificationDispatcher().dispatch(event)
  }
  return { event, deliveryIds }
}

/**
 * Persist an Activity row for a ledger without resolving/dispatching group
 * notifications. Shared-expense writers and logActivity build on this.
 */
export async function createActivityRow(
  ledgerId: string,
  args: LogActivityArgs,
  client: ActivityClient = prisma,
): Promise<Activity> {
  return client.activity.create({
    data: {
      id: args.id ?? randomId(),
      ledgerId,
      type: args.type,
      actorType: args.actor?.type ?? null,
      actorId: args.actor?.id ?? null,
      subjectType: args.subject?.type ?? null,
      subjectId: args.subject?.id ?? null,
      data: args.data,
      expenseCommentId: args.expenseCommentId ?? null,
      visibleInGroupFeed: args.visibleInGroupFeed ?? true,
    },
  })
}

export async function logActivity(
  groupId: string,
  args: LogActivityArgs,
  client: ActivityClient = prisma,
  ledgerId?: string,
): Promise<Activity> {
  const resolvedLedgerId =
    ledgerId ??
    (
      await client.group.findUnique({
        where: { id: groupId },
        select: { ledgerId: true },
      })
    )?.ledgerId
  if (!resolvedLedgerId) {
    throw new Error('Cannot log activity for a group without a ledger')
  }

  const activity = await createActivityRow(resolvedLedgerId, args, client)
  if (groupId === '') {
    // Shared-expense mutations use an empty group id plus the ledger id
    // because their ledger has no owning Group. Route those rows through the
    // shared notification pipeline so create/update notify active participants
    // and feed reads stay participant-scoped.
    const sharedExpense = await findSharedExpenseByLedgerId(
      client,
      resolvedLedgerId,
    )
    if (sharedExpense) {
      await planSharedExpenseActivityNotification({
        tx: client as Prisma.TransactionClient,
        sharedExpenseId: sharedExpense.id,
        activity,
        data: args.data,
        type: args.type,
        actor: args.actor ?? null,
        subject: args.subject ?? null,
        boss: args.notificationBoss,
      })
    }
  }
  return activity
}

export type ActivityListItem = Activity & {
  data: ActivityData | null
  actorName: string | null
  expense?: {
    id: string
    title: string
    amount: number
    expenseDate: Date
    categoryId: string
    splitMode: string
    paidBySplitMode: string
    originalAmount: number | null
    originalCurrency: string | null
    conversionRate: number | null
    conversionSource: string | null
    /**
     * Minimal split projection for viewer involvement (`isInvolving`) and the
     * per-row viewer share. Mirrors the expense-list wire shape minus display
     * names — parties are ids only. Empty for deleted expenses (use the stored
     * `affectedParticipants` snapshot instead).
     */
    paidByList: Array<{
      ledgerParticipant: { id: string; account: { id: string } | null }
      shares: number
    }>
    paidFor: Array<{
      ledgerParticipant: { id: string; account: { id: string } | null }
      shares: number
    }>
  } | null
}

/**
 * Read recent activities for a group's ledger.
 *
 * - Activities are ordered desc by time, offset/length as before.
 * - Expense metadata is fetched on demand for rows whose subject is an `EXPENSE`
 *   (the same-group lookup still works because we scope by the group's
 *   `ledgerId`).
 * - Actor display falls back through:
 *
 *   1. ACCOUNT: `Account.name`
 *   2. LEDGER_PARTICIPANT: `GroupMember → Account` → `temporaryName` → shortened
 *      placeholder username or real `email`
 *   3. `data.expense.title` / `data.member.displayName` /
 *      `data.invitation.displayLabel`
 * - `data` is parsed through {@link parseActivityData} so the web layer can
 *   render directly from a known shape; legacy/null rows return `null` rather
 *   than throw.
 */
export async function getActivities(
  groupId: string,
  options?: { offset?: number; length?: number },
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<ActivityListItem[]> {
  const group = await client.group.findUnique({
    where: { id: groupId },
    select: { ledgerId: true },
  })
  if (!group?.ledgerId) return []
  return getActivitiesForLedger(group.ledgerId, options, client)
}

/**
 * Read recent activities for any ledger (group-backed or group-less shared
 * expense). Callers are responsible for authorising access to the ledger.
 */
export async function getActivitiesForLedger(
  ledgerId: string,
  options?: { offset?: number; length?: number },
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<ActivityListItem[]> {
  const activities = await client.activity.findMany({
    where: { ledgerId, visibleInGroupFeed: true },
    orderBy: [{ time: 'desc' }],
    skip: options?.offset,
    take: options?.length,
  })

  const expenseSubjectIds = activities
    .filter(
      (activity) =>
        activity.subjectType === 'EXPENSE' && activity.subjectId !== null,
    )
    .map((activity) => activity.subjectId as string)
  const expenseRows = expenseSubjectIds.length
    ? await client.expense.findMany({
        where: { ledgerId, id: { in: expenseSubjectIds } },
        select: {
          id: true,
          title: true,
          amount: true,
          expenseDate: true,
          categoryId: true,
          splitMode: true,
          paidBySplitMode: true,
          originalAmount: true,
          originalCurrency: true,
          conversionRate: true,
          conversionSource: true,
          paidByList: {
            select: {
              ledgerParticipantId: true,
              shares: true,
              ledgerParticipant: {
                select: {
                  groupMember: {
                    select: { account: { select: { id: true } } },
                  },
                },
              },
            },
          },
          paidFor: {
            select: {
              ledgerParticipantId: true,
              shares: true,
              ledgerParticipant: {
                select: {
                  groupMember: {
                    select: { account: { select: { id: true } } },
                  },
                },
              },
            },
          },
        },
      })
    : []

  // Resolve actor display per row. Pre-fetch the lookups needed for the
  // common cases (account name lookup by id, ledger participant lookup
  // by id) so we don't N+1 over the whole activity list.
  const accountActorIds = activities
    .filter((a) => a.actorType === 'ACCOUNT' && a.actorId !== null)
    .map((a) => a.actorId as string)
  const accountActors =
    accountActorIds.length === 0
      ? []
      : await client.user.findMany({
          where: { id: { in: accountActorIds } },
          select: { id: true, name: true },
        })
  const accountActorName = new Map(accountActors.map((a) => [a.id, a.name]))

  const lpActorIds = activities
    .filter((a) => a.actorType === 'LEDGER_PARTICIPANT' && a.actorId !== null)
    .map((a) => a.actorId as string)
  const lpActors =
    lpActorIds.length === 0
      ? []
      : await client.ledgerParticipant.findMany({
          where: { id: { in: lpActorIds } },
          select: participantDisplayNameSelect(),
        })
  const lpActorLabel = new Map(
    lpActors.map((lp) => [
      lp.id,
      // `resolveParticipantDisplayName` accepts the same shape used for
      // non-PENDING invitees — temporaryName > placeholder username/real email
      // > displayName. The
      // invitation lookup includes every status, so a deleted/revoked
      // invitee's last-known label is still resolved.
      resolveParticipantDisplayName({
        groupMember: lp.groupMember
          ? { account: lp.groupMember.account }
          : null,
        invitations: lp.invitations,
        displayName: lp.displayName,
      }),
    ]),
  )

  return activities.map((activity): ActivityListItem => {
    const data = parseActivityData(activity.data)
    const actorName = resolveActorName({
      activity,
      accountActorName,
      lpActorLabel,
      data,
    })
    const expense = expenseFromActor(activity, expenseRows)
    return {
      ...activity,
      data,
      actorName,
      expense,
    }
  })
}

function resolveActorName(args: {
  activity: Activity
  accountActorName: Map<string, string>
  lpActorLabel: Map<string, string>
  data: ActivityData | null
}): string | null {
  const { activity, accountActorName, lpActorLabel, data } = args
  if (activity.actorType === 'ACCOUNT' && activity.actorId) {
    const fromAccount = accountActorName.get(activity.actorId)
    if (fromAccount) return fromAccount
  }
  if (activity.actorType === 'LEDGER_PARTICIPANT' && activity.actorId) {
    const fromLp = lpActorLabel.get(activity.actorId)
    if (fromLp) return fromLp
  }
  // When the actor relation has been deleted but `data` carries display
  // metadata (the migration promise is "activities remain readable after
  // deletion"), fall back to that copy.
  // NB: expense/group summaries are subject metadata, not actor names.
  if (data) {
    if (data.kind === 'member') {
      return data.displayName ?? data.targetDisplayName ?? null
    }
    if (data.kind === 'invitation') {
      return data.displayLabel ?? null
    }
    if (data.kind === 'expense_comment') {
      return data.authorName
    }
  }
  return null
}

function expenseFromActor(
  activity: Activity,
  expenses: Array<{
    id: string
    title: string
    amount: number
    expenseDate: Date
    categoryId: string
    splitMode: string
    paidBySplitMode: string
    originalAmount: number | null
    originalCurrency: string | null
    conversionRate: number | null
    conversionSource: string | null
    paidByList: Array<{
      ledgerParticipantId: string
      shares: number
      ledgerParticipant: {
        groupMember: { account: { id: string } | null } | null
      }
    }>
    paidFor: Array<{
      ledgerParticipantId: string
      shares: number
      ledgerParticipant: {
        groupMember: { account: { id: string } | null } | null
      }
    }>
  }>,
): ActivityListItem['expense'] {
  if (activity.subjectType !== 'EXPENSE' || activity.subjectId === null) {
    return null
  }
  const found = expenses.find((e) => e.id === activity.subjectId) ?? null
  if (!found) return null
  const toShare = (
    row: (typeof found.paidByList)[number],
  ): NonNullable<ActivityListItem['expense']>['paidByList'][number] => ({
    ledgerParticipant: {
      id: row.ledgerParticipantId,
      account: row.ledgerParticipant.groupMember?.account ?? null,
    },
    shares: row.shares,
  })
  return {
    id: found.id,
    title: found.title,
    amount: found.amount,
    expenseDate: found.expenseDate,
    categoryId: found.categoryId,
    splitMode: found.splitMode,
    paidBySplitMode: found.paidBySplitMode,
    originalAmount: found.originalAmount,
    originalCurrency: found.originalCurrency,
    conversionRate:
      found.conversionRate == null ? null : Number(found.conversionRate),
    conversionSource: found.conversionSource,
    paidByList: found.paidByList.map(toShare),
    paidFor: found.paidFor.map(toShare),
  }
}
