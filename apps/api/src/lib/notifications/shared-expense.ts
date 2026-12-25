import { prisma, type Prisma } from '@spliit/db'

import { getWebBaseUrl } from '../auth/urls'

/**
 * Shared expenses live on a group-less ledger. They are addressed by
 * `sharedExpenseId` instead of a group id, but reuse the expense delivery
 * categories and snapshots so account preferences keep working unchanged.
 */
export const SHARED_EXPENSE_GROUP_TYPE = 'SHARED_EXPENSE' as const
export const SHARED_EXPENSE_GROUP_NAME = 'Shared expense' as const

export type SharedExpenseNotificationClient =
  | Prisma.TransactionClient
  | typeof prisma

export type SharedExpenseNotificationAccount = {
  id: string
  name: string | null
  email?: string | null
}

export function sharedExpenseLink(sharedExpenseId: string): string {
  return `${getWebBaseUrl()}/shared-expenses/${encodeURIComponent(sharedExpenseId)}`
}

/**
 * Link target for a notification event. Shared-expense events always point at
 * the shared expense detail route (never a /groups route), and deleted expenses
 * keep the same detail link because there is no group fallback.
 */
export function activityBaseLink(event: {
  groupId: string
  sharedExpenseId?: string
}): string {
  if (event.sharedExpenseId) return sharedExpenseLink(event.sharedExpenseId)
  return `${getWebBaseUrl()}/groups/${event.groupId}`
}

export function activityExpenseLink(
  event: { groupId: string; sharedExpenseId?: string },
  expenseId?: string | null,
): string {
  const base = activityBaseLink(event)
  if (event.sharedExpenseId) return base
  return expenseId ? `${base}/expenses/${encodeURIComponent(expenseId)}` : base
}

export async function findSharedExpenseByLedgerId(
  client: SharedExpenseNotificationClient,
  ledgerId: string,
): Promise<{ id: string } | null> {
  return client.sharedExpense.findUnique({
    where: { ledgerId },
    select: { id: true },
  })
}

/**
 * Active accounts that may receive a notification for a shared expense.
 *
 * Excludes removed participants, deleted accounts, and pending invitees
 * (represented by a row with `accountId: null` plus `pendingFriendGroupId`).
 * Duplicate account links are collapsed so one participant never receives the
 * same notification twice.
 */
export async function resolveSharedExpenseRecipientAccountIds(args: {
  sharedExpenseId: string
  client?: SharedExpenseNotificationClient
}): Promise<string[]> {
  const client = args.client ?? prisma
  const participants =
    (await client.sharedExpenseParticipant.findMany({
      where: {
        sharedExpenseId: args.sharedExpenseId,
        removedAt: null,
        accountId: { not: null },
      },
      select: { accountId: true, removedAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })) ?? []
  const seen = new Set<string>()
  const accountIds: string[] = []
  for (const participant of participants) {
    if (
      participant.removedAt != null ||
      typeof participant.accountId !== 'string'
    )
      continue
    if (seen.has(participant.accountId)) continue
    seen.add(participant.accountId)
    accountIds.push(participant.accountId)
  }
  return accountIds
}

export type LoadedSharedExpenseAccounts = {
  id: string
  accounts: SharedExpenseNotificationAccount[]
}

/**
 * Load the active account-backed participants for a shared expense, deduped by
 * account id. Used to build the synthetic shared-expense group/member context
 * for snapshot rendering and notification dispatchers.
 */
export async function loadActiveSharedExpenseAccounts(args: {
  sharedExpenseId: string
  client?: SharedExpenseNotificationClient
}): Promise<LoadedSharedExpenseAccounts | null> {
  const client = args.client ?? prisma
  const sharedExpense = await client.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: {
      id: true,
      participants: {
        where: { removedAt: null, accountId: { not: null } },
        select: {
          accountId: true,
          removedAt: true,
          account: { select: { id: true, name: true, email: true } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    },
  })
  if (!sharedExpense) return null
  const seen = new Set<string>()
  const accounts: SharedExpenseNotificationAccount[] = []
  for (const participant of sharedExpense.participants ?? []) {
    const account = participant.account
    if (
      participant.removedAt != null ||
      participant.accountId === null ||
      !account ||
      seen.has(account.id)
    )
      continue
    seen.add(account.id)
    accounts.push({
      id: account.id,
      name: account.name,
      email: account.email,
    })
  }
  return { id: sharedExpense.id, accounts }
}

/**
 * Resolve a single active shared-expense participant account. Used by the
 * legacy channel dispatchers when a targeted recipient id is supplied.
 */
export async function loadActiveSharedExpenseAccount(args: {
  sharedExpenseId: string
  accountId: string
  client?: SharedExpenseNotificationClient
}): Promise<SharedExpenseNotificationAccount | null> {
  const client = args.client ?? prisma
  const participant = await client.sharedExpenseParticipant.findFirst({
    where: {
      sharedExpenseId: args.sharedExpenseId,
      accountId: args.accountId,
      removedAt: null,
    },
    select: {
      accountId: true,
      removedAt: true,
      account: { select: { id: true, name: true, email: true } },
    },
  })
  if (
    !participant ||
    participant.removedAt != null ||
    participant.accountId === null ||
    (typeof participant.accountId === 'string' &&
      participant.accountId !== args.accountId)
  )
    return null
  return participant.account ?? null
}
