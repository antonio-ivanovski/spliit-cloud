import { Link } from '@tanstack/react-router'
import { ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { useCurrentGroup } from '@/app/groups/[groupId]/current-group-context'
import { CategoryIcon } from '@/app/groups/[groupId]/expenses/category-icon'
import { categoryFromId } from '@/app/groups/[groupId]/stats/category-utils'
import { useSyncedAccountPreferences } from '@/components/account-preferences-sync'
import { ParticipantAvatar } from '@/components/participant-avatar'
import { useLocale } from '@/i18n/react'
import { detectDeviceTimeZone } from '@/lib/account-preferences'
import { useCurrentAccount } from '@/lib/use-current-account'
import { useOnlineStatus } from '@/lib/use-online-status'
import {
  formatCurrency,
  formatZonedDate,
  getCurrencyFromGroup,
} from '@/lib/utils'
import { trpc } from '@/trpc/client'

/**
 * Read-only shared-expense list for a FRIEND ledger. Rendered outside the
 * normal filtered expense list/pagination so shared entries are never merged or
 * double-counted there.
 */
export function FriendLedgerSharedExpenses() {
  const { group } = useCurrentGroup()
  const { data: account } = useCurrentAccount()
  if (!group || group.groupType !== 'FRIEND' || !account?.id) return null
  // Only active members may discover the peer's shared expenses. Pending
  // invitees and public viewers can see the friend ledger shell without
  // learning about shared expenses they are not part of yet.
  const isActiveMember =
    Array.isArray(group.members) &&
    group.members.some(
      (member) => member.status === 'ACTIVE' && member.accountId === account.id,
    )
  if (!isActiveMember) return null
  const peerAccountId = group.members.find(
    (member) => member.status === 'ACTIVE' && member.accountId !== account.id,
  )?.accountId
  if (!peerAccountId) return null
  return <FriendLedgerSharedExpensesList friendAccountId={peerAccountId} />
}

function FriendLedgerSharedExpensesList({
  friendAccountId,
}: {
  friendAccountId: string
}) {
  const { t } = useTranslation(undefined, {
    keyPrefix: 'SharedExpenses.friendLedger',
  })
  const locale = useLocale()
  const accountPreferences = useSyncedAccountPreferences()
  const accountTimeZone =
    accountPreferences?.timeZone ?? detectDeviceTimeZone() ?? 'UTC'
  const isOnline = useOnlineStatus()
  const sharedExpensesQuery = trpc.sharedExpenses.listForFriend.useQuery(
    { friendAccountId },
    { enabled: isOnline, retry: false },
  )
  if (
    !isOnline ||
    sharedExpensesQuery.isLoading ||
    sharedExpensesQuery.isError
  ) {
    return null
  }
  const sharedExpenses = sharedExpensesQuery.data?.sharedExpenses ?? []
  if (sharedExpenses.length === 0) return null

  return (
    <section
      className="mx-4 mt-2 flex flex-col gap-2 sm:mx-6"
      aria-labelledby="friend-ledger-shared-expenses-title"
      data-testid="friend-ledger-shared-expenses"
    >
      <div>
        <h2
          id="friend-ledger-shared-expenses-title"
          className="text-xs font-medium tracking-wide text-muted-foreground uppercase"
        >
          {t('title')}
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t('description')}
        </p>
      </div>
      <ul className="grid gap-2">
        {sharedExpenses.map((expense) => {
          const currency = getCurrencyFromGroup(expense)
          const expenseTimeZone =
            (expense as { expenseTimeZone?: string | null }).expenseTimeZone ||
            accountTimeZone
          const names = expense.participants
            .map((participant) => participant.name)
            .join(', ')
          return (
            <li key={expense.id}>
              <Link
                to="/shared-expenses/$sharedExpenseId"
                params={{ sharedExpenseId: expense.id }}
                data-testid={`friend-shared-expense-${expense.id}`}
                className="flex min-w-0 items-center gap-3 rounded-lg border bg-card px-3 py-2.5 text-sm text-foreground no-underline outline-hidden transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                <CategoryIcon
                  category={categoryFromId(expense.categoryId)}
                  className="h-4 w-4 shrink-0 text-muted-foreground"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate font-medium">
                      {expense.title}
                    </span>
                    <span className="shrink-0 font-semibold tabular-nums">
                      {formatCurrency(currency, expense.amount, locale)}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <span className="flex -space-x-1.5">
                      {expense.participants.map((participant) => (
                        <ParticipantAvatar
                          key={participant.id}
                          participant={{
                            id: participant.accountId ?? participant.id,
                            name: participant.name,
                            account: participant.accountId
                              ? {
                                  id: participant.accountId,
                                  name: participant.name,
                                  image: participant.image,
                                }
                              : null,
                          }}
                          size="xs"
                          className="ring-2 ring-card"
                        />
                      ))}
                    </span>
                    <span className="whitespace-nowrap">
                      {formatZonedDate(
                        new Date(expense.expenseDate),
                        locale,
                        expenseTimeZone,
                        { dateStyle: 'medium' },
                      )}
                    </span>
                    <span aria-hidden>·</span>
                    <span className="min-w-0">{t('splitWith', { names })}</span>
                    {expense.yourShare != null && (
                      <>
                        <span aria-hidden>·</span>
                        <span className="whitespace-nowrap">
                          {t('yourShare', {
                            amount: formatCurrency(
                              currency,
                              expense.yourShare,
                              locale,
                            ),
                          })}
                        </span>
                      </>
                    )}
                  </div>
                </div>
                <ChevronRight
                  className="hidden h-4 w-4 shrink-0 text-muted-foreground sm:block rtl:rotate-180"
                  aria-hidden="true"
                />
              </Link>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
