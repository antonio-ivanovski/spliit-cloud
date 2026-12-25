import { prisma } from '@spliit/db'
import { formatBudgetPeriodRange } from '@spliit/domain'

import { getWebBaseUrl } from '../auth/urls'
import { isPlaceholderEmail } from '../invitations/display'
import { sendEmail } from '../mail/send'
import { renderBudgetAlertEmail } from '../mail/templates/budget-alert'
import { renderExpenseActivityEmail } from '../mail/templates/expense-activity'
import { renderFriendLedgerEmail } from '../mail/templates/friend-ledger'
import { renderGroupActivityEmail } from '../mail/templates/group-activity'
import { renderGroupDeletionEmail } from '../mail/templates/group-deletion'
import { allowUserGeneratedEmail } from '../outbound-email-rate-limit'
import {
  PermanentDeliveryError,
  TransientDeliveryError,
  type EmailDeliverySender,
} from './delivery-senders'
import type { DeliverySnapshotV1 } from './delivery-snapshot'
import {
  formatNotificationAmount,
  formatNotificationDate,
  formatNotificationDateTime,
  formatNotificationNumber,
  formatNotificationPercent,
} from './format'
import { formatPersonalShareLine } from './personal-expense-share'
import { buildEmailUnsubscribeMetadata } from './unsubscribe'

function actorName(snapshot: DeliverySnapshotV1): string {
  return snapshot.actor?.name ?? 'Someone'
}

/** "You" when the recipient is the actor, so the line reads personally. */
function displayActorName(snapshot: DeliverySnapshotV1): string {
  if (
    snapshot.actor &&
    snapshot.actor.id === snapshot.recipient.accountId &&
    snapshot.actor.name
  ) {
    return 'You'
  }
  return actorName(snapshot)
}

/**
 * Locale-formatted "You owe X" line for expense_created/expense_updated
 * snapshots. Null when the snapshot carries no share (deleted rows, zero-share
 * recipients, or pre-change snapshots).
 */
function expensePersonalLine(
  snapshot: Extract<
    DeliverySnapshotV1,
    { kind: 'expense_created' } | { kind: 'expense_updated' }
  >,
  locale: string,
): string | null {
  if (!snapshot.personal) return null
  const personal = snapshot.personal
  return formatPersonalShareLine(personal, (cents) =>
    formatNotificationAmount(cents, personal.currencyCode, locale),
  )
}

/**
 * Per-recipient group label. Friend-ledger snapshots carry a peer-aware
 * `displayName`; every other snapshot (and all pre-enrichment rows) falls back
 * to the raw group name.
 */
function groupDisplayNameOf(snapshot: DeliverySnapshotV1): string {
  const group = snapshot.group as { name: string; displayName?: unknown }
  return typeof group.displayName === 'string' && group.displayName.length > 0
    ? group.displayName
    : group.name
}

function groupMemberCountOf(snapshot: DeliverySnapshotV1): number | null {
  const group = snapshot.group as { memberCount?: unknown }
  return typeof group.memberCount === 'number' &&
    Number.isInteger(group.memberCount) &&
    group.memberCount >= 0
    ? group.memberCount
    : null
}

/** " · 5 members" suffix for the email group header, or empty. */
function memberCountSuffix(memberCount: number | null): string {
  return memberCount != null ? ` · ${memberCount} members` : ''
}

/**
 * Pre-formatted payer line for created-expense emails, e.g. "Alice (€30.00),
 * Bob (€12.00) +1 more". Null when the snapshot carries no payers so callers
 * keep the generic copy.
 */
function expensePaidByLine(
  expense: {
    paidBy?: Array<{ name: string; amount: number }>
    paidByOverflowCount?: number
    currencyCode: string | null
  },
  locale: string,
): string | null {
  const payers = expense.paidBy ?? []
  if (payers.length === 0) return null
  const parts = payers.map((payer) => {
    const amount =
      formatNotificationAmount(payer.amount, expense.currencyCode, locale) ??
      String(payer.amount)
    return `${payer.name} (${amount})`
  })
  const overflow = expense.paidByOverflowCount ?? 0
  if (overflow > 0) parts.push(`+${overflow} more`)
  return parts.join(', ')
}

function isTransientCode(code: string | undefined): boolean {
  if (!code) return false
  return (
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'EPIPE'
  )
}

function isPermanentCode(code: string | undefined): boolean {
  if (!code) return false
  return code === 'EENVELOPE' || code === 'EADDRINFO' || code === 'EINVAL'
}

function isCloudflareRestError(record: Record<string, unknown>): boolean {
  if (record.provider === 'cloudflare-email') return true
  const code = record.code
  return typeof code === 'string' && code.startsWith('CF_')
}

/**
 * Cloudflare REST (HTTPS) failures use HTTP semantics, which are inverted
 * relative to SMTP reply codes: 4xx (auth, validation, domain not onboarded) is
 * permanent, while 429/5xx/network/timeout is transient and worth retrying.
 * Must branch before the SMTP responseCode mapping below, where 5xx means
 * permanent (mailbox unavailable).
 */
function classifyCloudflareRestError(
  code: string | undefined,
  responseCode: number | undefined,
): 'transient' | 'permanent' {
  if (code === 'CF_TIMEOUT' || code === 'CF_NETWORK') return 'transient'
  // The provider accepted the request but will never deliver to this
  // recipient (bounce or suppression list): retrying cannot succeed.
  if (code === 'CF_PERMANENT_BOUNCE') return 'permanent'
  if (responseCode === 429 || responseCode === 408) return 'transient'
  if (typeof responseCode === 'number') {
    if (responseCode >= 500) return 'transient'
    if (responseCode >= 400) return 'permanent'
  }
  return 'transient'
}

export function classifyEmailError(err: unknown): 'transient' | 'permanent' {
  if (!err || typeof err !== 'object') return 'transient'
  const record = err as Record<string, unknown>
  const code = typeof record.code === 'string' ? record.code : undefined
  const responseCode =
    typeof record.responseCode === 'number' ? record.responseCode : undefined
  if (isCloudflareRestError(record)) {
    return classifyCloudflareRestError(code, responseCode)
  }
  if (isPermanentCode(code)) return 'permanent'
  if (isTransientCode(code)) return 'transient'
  if (typeof responseCode === 'number') {
    if (responseCode >= 500) return 'permanent'
    if (responseCode >= 400) return 'transient'
  }
  if (typeof record.command === 'string' && !responseCode) return 'permanent'
  return 'transient'
}

function describeError(err: unknown): {
  code: string
  providerStatus?: number
  message: string
} {
  if (!err || typeof err !== 'object') {
    return { code: 'UNKNOWN', message: 'Unknown email error' }
  }
  const record = err as Record<string, unknown>
  const code =
    typeof record.code === 'string' || typeof record.code === 'number'
      ? String(record.code)
      : 'UNKNOWN'
  const providerStatus =
    typeof record.responseCode === 'number' ? record.responseCode : undefined
  const rawMessage =
    typeof record.message === 'string' && record.message.length > 0
      ? record.message
      : 'Email send failed'
  const cleaned = rawMessage.replace(/\s+/g, ' ').trim().slice(0, 200)
  return { code, providerStatus, message: cleaned }
}

function renderSnapshotEmail(args: {
  snapshot: DeliverySnapshotV1
  unsubscribeUrl?: string
  brandBaseUrl: string
}): Promise<{ subject: string; text: string; html: string }> {
  const { snapshot, unsubscribeUrl, brandBaseUrl } = args
  // Group-scoped phrasing ("in Trip") uses the per-recipient display name
  // (peer-aware for friend ledgers), falling back to the real group name for
  // pre-enrichment snapshots. The recipient display name (exposed on the
  // snapshot) is reserved for greetings addressed to the recipient.
  const groupDisplayName = groupDisplayNameOf(snapshot)
  const groupMemberCount = groupMemberCountOf(snapshot)
  const actor = actorName(snapshot)
  const link = snapshot.link
  const locale = snapshot.recipient.locale ?? 'en-US'

  switch (snapshot.kind) {
    case 'budget_alert': {
      const used =
        formatNotificationAmount(
          snapshot.budget.used,
          snapshot.budget.currencyCode,
          locale,
        ) ?? String(snapshot.budget.used)
      const limit =
        formatNotificationAmount(
          snapshot.budget.limit,
          snapshot.budget.currencyCode,
          locale,
        ) ?? String(snapshot.budget.limit)
      const percentage =
        snapshot.budget.limit > 0
          ? (snapshot.budget.used / snapshot.budget.limit) * 100
          : 0
      const periodStart = new Date(snapshot.budget.periodStart)
      const periodEnd = new Date(snapshot.budget.periodEnd)
      const periodRange = snapshot.budget.period
        ? formatBudgetPeriodRange(
            snapshot.budget.period,
            periodStart,
            periodEnd,
            (date) => formatNotificationDate(date, locale) ?? '',
          )
        : `${formatNotificationDate(periodStart, locale) ?? ''} – ${formatNotificationDate(periodEnd, locale) ?? ''}`
      return renderBudgetAlertEmail({
        kind: 'budget_alert',
        subject: `[Spliit Cloud] ${snapshot.budget.alertType === 'OVER' ? 'Budget exceeded' : 'Budget trending over'}: ${snapshot.budget.name}`,
        text: `${snapshot.budget.name}: ${used} of ${limit} spent in ${groupDisplayName}.\n\nView budget:\n${link}`,
        brandBaseUrl,
        budgetName: snapshot.budget.name,
        groupName: groupDisplayName,
        usedStr: used,
        limitStr: limit,
        percentage,
        percentageLabel: formatNotificationPercent(percentage, locale),
        periodRange,
        alertType: snapshot.budget.alertType,
        budgetUrl: link,
        unsubscribeUrl,
      })
    }
    case 'expense_created': {
      const displayActor = displayActorName(snapshot)
      const personalLine = expensePersonalLine(snapshot, locale)
      const paidByLine = expensePaidByLine(snapshot.expense, locale)
      const categoryName = snapshot.expense.categoryName ?? null
      const detailLines = [
        personalLine ? `\n\n${personalLine}` : '',
        categoryName ? `\nCategory: ${categoryName}` : '',
        paidByLine ? `\nPaid by: ${paidByLine}` : '',
      ].join('')
      return renderExpenseActivityEmail({
        kind: 'expense',
        subject: `[Spliit Cloud] ${displayActor} added "${snapshot.expense.description}" to ${groupDisplayName}`,
        text: `${displayActor} added "${snapshot.expense.description}" in ${groupDisplayName}${memberCountSuffix(groupMemberCount)}.${detailLines}\n\nView it here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: displayActor,
        title: snapshot.expense.description,
        amountStr: formatNotificationAmount(
          snapshot.expense.amount,
          snapshot.expense.currencyCode,
          locale,
        ),
        date: formatNotificationDate(snapshot.date, locale),
        expenseUrl: link,
        unsubscribeUrl,
        personalLine,
        categoryName,
        paidByLine,
        groupMemberCount,
        eventType: 'EXPENSE_CREATED',
      })
    }
    case 'expense_updated': {
      const displayActor = displayActorName(snapshot)
      const personalLine = expensePersonalLine(snapshot, locale)
      return renderExpenseActivityEmail({
        kind: 'expense',
        subject: `[Spliit Cloud] ${displayActor} updated "${snapshot.expense.description}" in ${groupDisplayName}`,
        text: `${displayActor} updated "${snapshot.expense.description}" in ${groupDisplayName}${memberCountSuffix(groupMemberCount)}.\n\nChanged: ${snapshot.changedFields.join(', ')}${personalLine ? `\n\n${personalLine}` : ''}\n\nView it here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: displayActor,
        title: snapshot.expense.description,
        amountStr: formatNotificationAmount(
          snapshot.expense.amount,
          snapshot.expense.currencyCode,
          locale,
        ),
        date: null,
        changedFields: snapshot.changedFields,
        expenseUrl: link,
        unsubscribeUrl,
        personalLine,
        groupMemberCount,
        eventType: 'EXPENSE_UPDATED',
      })
    }
    case 'expense_deleted':
      return renderExpenseActivityEmail({
        kind: 'expense',
        subject: `[Spliit Cloud] ${actor} removed "${snapshot.expense.description}" from ${groupDisplayName}`,
        text: `${actor} removed "${snapshot.expense.description}" from ${groupDisplayName}${snapshot.stopped ? ' and the recurrence was stopped' : ''}.\n\nView it here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: actor,
        title: snapshot.expense.description,
        amountStr: formatNotificationAmount(
          snapshot.expense.amount,
          snapshot.expense.currencyCode,
          locale,
        ),
        date: formatNotificationDate(snapshot.date, locale),
        stopped: snapshot.stopped,
        expenseUrl: link,
        unsubscribeUrl,
        eventType: snapshot.stopped
          ? 'RECURRING_EXPENSE_STOPPED'
          : 'EXPENSE_DELETED',
      })
    case 'expense_comment': {
      const excerpt = snapshot.comment.excerpt.trim()
      return renderExpenseActivityEmail({
        kind: 'expense_comment',
        subject: `[Spliit Cloud] ${actor} commented on "${snapshot.expense.description}" in ${groupDisplayName}`,
        text: `${actor} commented on "${snapshot.expense.description}" in ${groupDisplayName}.${excerpt ? `\n\n"${excerpt}"` : ''}\n\nView it here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: actor,
        title: snapshot.expense.description,
        excerpt,
        expenseUrl: link,
        unsubscribeUrl,
      })
    }
    case 'recurring_created': {
      const paidByLine = expensePaidByLine(snapshot.expense, locale)
      return renderExpenseActivityEmail({
        kind: 'expense',
        subject: `[Spliit Cloud] ${actor} created recurring "${snapshot.expense.description}" in ${groupDisplayName}`,
        text: `${actor} created recurring "${snapshot.expense.description}" in ${groupDisplayName}${memberCountSuffix(groupMemberCount)} (${snapshot.recurrence.rule}).${snapshot.expense.categoryName ? `\nCategory: ${snapshot.expense.categoryName}` : ''}${paidByLine ? `\nPaid by: ${paidByLine}` : ''}\n\nView it here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: actor,
        title: snapshot.expense.description,
        amountStr: formatNotificationAmount(
          snapshot.expense.amount,
          snapshot.expense.currencyCode,
          locale,
        ),
        date: formatNotificationDate(snapshot.date, locale),
        recurrence: snapshot.recurrence.rule,
        expenseUrl: link,
        unsubscribeUrl,
        categoryName: snapshot.expense.categoryName ?? null,
        paidByLine,
        groupMemberCount,
        eventType: 'RECURRING_EXPENSE_CREATED',
      })
    }
    case 'recurring_occurrence': {
      const paidByLine = expensePaidByLine(snapshot.expense, locale)
      return renderExpenseActivityEmail({
        kind: 'expense',
        subject: `[Spliit Cloud] ${actor} added "${snapshot.expense.description}" to ${groupDisplayName}`,
        text: `${actor} added "${snapshot.expense.description}" in ${groupDisplayName}${memberCountSuffix(groupMemberCount)} (${snapshot.recurrence.rule}).${snapshot.expense.categoryName ? `\nCategory: ${snapshot.expense.categoryName}` : ''}${paidByLine ? `\nPaid by: ${paidByLine}` : ''}\n\nView it here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: actor,
        title: snapshot.expense.description,
        amountStr: formatNotificationAmount(
          snapshot.expense.amount,
          snapshot.expense.currencyCode,
          locale,
        ),
        date: null,
        recurrence: snapshot.recurrence.rule,
        expenseUrl: link,
        unsubscribeUrl,
        categoryName: snapshot.expense.categoryName ?? null,
        paidByLine,
        groupMemberCount,
        eventType: 'EXPENSE_CREATED',
      })
    }
    case 'recurring_summary': {
      const noun = snapshot.occurrenceCount === 1 ? 'expense' : 'expenses'
      const countLabel = formatNotificationNumber(
        snapshot.occurrenceCount,
        locale,
      )
      const startDate =
        formatNotificationDate(snapshot.dateRange.start, locale) ??
        snapshot.dateRange.start
      const endDate =
        formatNotificationDate(snapshot.dateRange.end, locale) ??
        snapshot.dateRange.end
      const verb =
        snapshot.operation === 'update'
          ? 'updated'
          : snapshot.operation === 'delete'
            ? 'removed'
            : 'added'
      const heading =
        snapshot.operation === 'update'
          ? `${countLabel} recurring ${noun} updated`
          : snapshot.operation === 'delete'
            ? `${countLabel} recurring ${noun} removed`
            : `${countLabel} recurring ${noun} caught up`
      const titleStr = snapshot.title ? ` "${snapshot.title}"` : ''
      const stoppedSuffix = snapshot.stopped
        ? ' and the recurrence was stopped'
        : ''
      return renderExpenseActivityEmail({
        kind: 'recurring_expense_summary',
        subject: `[Spliit Cloud] ${heading} in ${groupDisplayName}`,
        text: `${actor} ${verb} ${countLabel} recurring ${noun}${titleStr} (${snapshot.recurrence.rule}) in ${groupDisplayName} for ${startDate} through ${endDate}${stoppedSuffix}.\n\nView it here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: actor,
        title: snapshot.title,
        count: snapshot.occurrenceCount,
        countLabel,
        startDate,
        endDate,
        groupUrl: link,
        unsubscribeUrl,
        operation: snapshot.operation,
        stopped: snapshot.stopped,
        recurrence: snapshot.recurrence.rule,
      })
    }
    case 'recurring_stopped': {
      const titleStr = snapshot.title ? ` "${snapshot.title}"` : ''
      return renderExpenseActivityEmail({
        kind: 'expense',
        subject: `[Spliit Cloud] ${actor} stopped recurring${titleStr} in ${groupDisplayName}`,
        text: `${actor} stopped the recurring expense${titleStr} (${snapshot.recurrence.rule}) in ${groupDisplayName}.\n\nView it here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: actor,
        title: snapshot.title ?? 'Recurring expense',
        amountStr: null,
        date: null,
        recurrence: snapshot.recurrence.rule,
        expenseUrl: link,
        unsubscribeUrl,
        eventType: 'RECURRING_EXPENSE_STOPPED',
      })
    }
    case 'import_summary': {
      const noun = snapshot.import.count === 1 ? 'expense' : 'expenses'
      const totalStr = formatNotificationAmount(
        snapshot.totalAmount ?? null,
        snapshot.currencyCode ?? null,
        locale,
      )
      const source = snapshot.import.source
      return renderExpenseActivityEmail({
        kind: 'import_summary',
        subject: `[Spliit Cloud] ${formatNotificationNumber(snapshot.import.count, locale)} ${noun} imported in ${groupDisplayName}`,
        text: `${actor} imported ${formatNotificationNumber(snapshot.import.count, locale)} ${noun}${source ? ` from ${source}` : ''} in ${groupDisplayName}${totalStr ? ` (total ${totalStr})` : ''}.\n\nView the group here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: actor,
        count: snapshot.import.count,
        countLabel: formatNotificationNumber(snapshot.import.count, locale),
        sourceProvider: source,
        totalStr,
        groupUrl: link,
        unsubscribeUrl,
      })
    }
    case 'category_bulk': {
      const noun = snapshot.count === 1 ? 'expense' : 'expenses'
      return renderExpenseActivityEmail({
        kind: 'expense_categories_bulk_updated',
        subject: `[Spliit Cloud] Expense categories updated in ${groupDisplayName}`,
        text: `${actor} updated categories for ${formatNotificationNumber(snapshot.count, locale)} ${noun}${snapshot.distinctCategories != null ? ` across ${formatNotificationNumber(snapshot.distinctCategories, locale)} categories` : ''} in ${groupDisplayName}.\n\nView the group here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: actor,
        count: snapshot.count,
        countLabel: formatNotificationNumber(snapshot.count, locale),
        distinctCategories: snapshot.distinctCategories ?? null,
        distinctCategoriesLabel:
          snapshot.distinctCategories != null
            ? formatNotificationNumber(snapshot.distinctCategories, locale)
            : null,
        groupUrl: link,
        unsubscribeUrl,
      })
    }
    case 'group_activity':
      return renderGroupActivityEmail({
        subject: `[Spliit Cloud] ${snapshot.action} in ${groupDisplayName}`,
        text: `${snapshot.action} in ${groupDisplayName} by ${actor}${snapshot.summary ? `.\n\n${snapshot.summary}` : ''}.\n\nView the group here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: actor,
        activityLabel: snapshot.action,
        summary: snapshot.summary ?? null,
        groupUrl: link,
        unsubscribeUrl,
      })
    case 'group_deletion': {
      const scheduleLabel = snapshot.scheduledDeletionAt
        ? formatNotificationDateTime(
            snapshot.scheduledDeletionAt,
            locale,
            snapshot.recipient.timeZone,
          )
        : null
      const deletedAtLabel = formatNotificationDateTime(
        snapshot.occurredAt,
        locale,
        snapshot.recipient.timeZone,
      )
      const formatBalanceLines = (section: {
        currencyCode: string | null
        currency?: string | null
        participants: Array<{
          name: string
          netBalance: number
          isSelf?: boolean
        }>
      }) =>
        section.participants.map((participant) => {
          const amount =
            formatNotificationAmount(
              Math.abs(participant.netBalance),
              section.currencyCode,
              locale,
              section.currency,
            ) ?? String(Math.abs(participant.netBalance))
          if (participant.netBalance > 0) {
            return `${participant.isSelf ? 'You are' : `${participant.name} is`} owed ${amount}`
          }
          if (participant.netBalance < 0) {
            return `${participant.isSelf ? 'You owe' : `${participant.name} owes`} ${amount}`
          }
          return `${participant.isSelf ? 'You are' : `${participant.name} is`} settled up`
        })
      const currencyLabelFor = (section: {
        currencyCode: string | null
        currency?: string | null
      }) => section.currencyCode || section.currency?.trim() || null
      const balanceSections: Array<{ heading: string; lines: string[] }> = []
      const currencyBuckets = snapshot.currencyBalances ?? []
      // Converted base totals can show everyone settled up while original
      // currency debts offset: omit that contradictory section. Keep it when
      // it carries a real converted debt (for example conversion-rate
      // differences that per-currency buckets cannot express).
      const convertedHasDebt = snapshot.balances?.participants.some(
        (participant) => participant.netBalance !== 0,
      )
      if (
        snapshot.balances &&
        (currencyBuckets.length === 0 || convertedHasDebt)
      ) {
        const currencyLabel = currencyLabelFor(snapshot.balances)
        const suffix = currencyBuckets.length > 0 ? ', converted' : ''
        balanceSections.push({
          heading: currencyLabel
            ? `Balances (${currencyLabel}${suffix})`
            : `Balances${suffix ? ` (${suffix.slice(2)})` : ''}`,
          lines: formatBalanceLines(snapshot.balances),
        })
      }
      for (const bucket of currencyBuckets) {
        const currencyLabel = currencyLabelFor(bucket)
        balanceSections.push({
          heading: currencyLabel ? `Balances in ${currencyLabel}` : 'Balances',
          lines: formatBalanceLines(bucket),
        })
      }
      const hasUnsettledBalances = [
        snapshot.balances,
        ...(snapshot.currencyBalances ?? []),
      ].some((section) =>
        section?.participants.some(
          (participant) => participant.netBalance !== 0,
        ),
      )
      const groupUrl = snapshot.link
      const exportUrl =
        snapshot.event === 'scheduled'
          ? `${brandBaseUrl}/groups/${snapshot.group.id}/edit`
          : null
      const actorLabel = snapshot.actor?.name
        ? displayActorName(snapshot)
        : null
      return renderGroupDeletionEmail({
        event: snapshot.event,
        archive: snapshot.archive === true || snapshot.event === 'archived',
        isFriendLedger: snapshot.group.type === 'FRIEND',
        brandBaseUrl,
        groupDisplayName,
        actorName: actorLabel,
        scheduledDeletionAtLabel: scheduleLabel,
        deletedAtLabel,
        balanceSections,
        hasUnsettledBalances,
        groupUrl,
        exportUrl,
      })
    }
    case 'settlement': {
      const paidByLine = expensePaidByLine(snapshot.expense, locale)
      return renderExpenseActivityEmail({
        kind: 'expense',
        subject: `[Spliit Cloud] ${actor} settled "${snapshot.expense.description}" in ${groupDisplayName}`,
        text: `${actor} settled "${snapshot.expense.description}" in ${groupDisplayName}${memberCountSuffix(groupMemberCount)}.${paidByLine ? `\nPaid by: ${paidByLine}` : ''}\n\nView it here:\n${link}`,
        brandBaseUrl,
        groupDisplayName: groupDisplayName,
        actorName: actor,
        title: snapshot.expense.description,
        amountStr: formatNotificationAmount(
          snapshot.expense.amount,
          snapshot.expense.currencyCode,
          locale,
        ),
        date: null,
        expenseUrl: link,
        unsubscribeUrl,
        paidByLine,
        groupMemberCount,
        eventType: 'EXPENSE_CREATED',
      })
    }
    case 'invitation':
      return renderGroupActivityEmail({
        subject: `[Spliit Cloud] ${snapshot.inviterName} invited you to ${snapshot.group.name}`,
        text: `${snapshot.inviterName} (${snapshot.inviterRole.toLowerCase()}) invited you to join "${snapshot.group.name}" on Spliit Cloud.\n\nOpen the invitation:\n${link}`,
        brandBaseUrl,
        groupDisplayName: snapshot.group.name,
        actorName: snapshot.inviterName,
        activityLabel: `${snapshot.inviterName} invited you to ${snapshot.group.name}`,
        summary: null,
        groupUrl: link,
        unsubscribeUrl,
      })
    case 'friend_added':
      return renderFriendLedgerEmail({
        inviterName: snapshot.friendName,
        isNewUser: false,
        unsubscribeUrl,
      })
  }
}

export class EmailDeliverySenderImpl implements EmailDeliverySender {
  async send(args: {
    deliveryId: string
    snapshot: DeliverySnapshotV1
    recipientAccountId: string
  }): Promise<void> {
    const account = await prisma.user.findUnique({
      where: { id: args.recipientAccountId },
      select: { email: true, emailVerified: true },
    })
    if (!account || !account.email) {
      throw new PermanentDeliveryError(
        'Account not found for recipient',
        'TARGET_GONE',
      )
    }
    if (!account.emailVerified) {
      throw new PermanentDeliveryError(
        'Recipient email is not verified',
        'TARGET_GONE',
      )
    }
    if (isPlaceholderEmail(account.email)) {
      throw new PermanentDeliveryError(
        'Recipient email is a placeholder',
        'TARGET_GONE',
      )
    }

    if (
      args.snapshot.kind === 'invitation' ||
      args.snapshot.kind === 'friend_added'
    ) {
      const senderAccountId = args.snapshot.actor?.id
      if (!senderAccountId) {
        throw new PermanentDeliveryError(
          'User-generated email is missing its sender',
          'DATA_CONTRACT',
        )
      }
      if (
        !allowUserGeneratedEmail({
          senderAccountId,
          recipientEmail: account.email,
          policy:
            args.snapshot.kind === 'invitation'
              ? 'invitation-email'
              : 'friend-ledger-email',
        })
      ) {
        return
      }
    }

    let unsubscribeUrl: string | undefined
    let unsubscribeHeaders:
      | { 'List-Unsubscribe': string; 'List-Unsubscribe-Post': string }
      | undefined
    let unsubscribeFooter: string | undefined
    if (args.snapshot.unsubscribeCategory) {
      const metadata = await buildEmailUnsubscribeMetadata({
        accountId: args.recipientAccountId,
        category: args.snapshot.unsubscribeCategory,
      })
      if (metadata) {
        unsubscribeUrl = metadata.url
        unsubscribeHeaders = metadata.headers
        unsubscribeFooter = metadata.textFooter
      }
    }

    let rendered: { subject: string; text: string; html: string }
    try {
      rendered = await renderSnapshotEmail({
        snapshot: args.snapshot,
        unsubscribeUrl,
        brandBaseUrl: getWebBaseUrl(),
      })
    } catch (error) {
      const { code, message } = describeError(error)
      throw new PermanentDeliveryError(
        `Email render failed: ${message}`,
        code || 'DATA_CONTRACT',
      )
    }

    const headers: Record<string, string> = {
      // No Message-ID: Cloudflare generates it and rejects the whole
      // request when callers set platform-controlled headers. The delivery
      // id stays traceable via an allowed X- header instead.
      'X-Spliit-Delivery-Id': args.deliveryId,
    }
    if (unsubscribeHeaders) {
      headers['List-Unsubscribe'] = unsubscribeHeaders['List-Unsubscribe']
      headers['List-Unsubscribe-Post'] =
        unsubscribeHeaders['List-Unsubscribe-Post']
    }

    try {
      await sendEmail({
        to: account.email,
        subject: rendered.subject,
        text: `${rendered.text}${unsubscribeFooter ?? ''}`,
        html: rendered.html,
        headers,
      })
    } catch (error) {
      const { code, providerStatus, message } = describeError(error)
      if (classifyEmailError(error) === 'permanent') {
        throw new PermanentDeliveryError(
          `Email send failed: ${message}`,
          code,
          providerStatus,
        )
      }
      throw new TransientDeliveryError(
        `Email send failed: ${message}`,
        code,
        providerStatus,
      )
    }
  }
}

export const emailDeliverySender: EmailDeliverySender =
  new EmailDeliverySenderImpl()
