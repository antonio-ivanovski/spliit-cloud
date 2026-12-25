import { Link } from '@tanstack/react-router'
import { ChevronRight } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'

import { CategoryIcon } from '@/app/groups/[groupId]/expenses/category-icon'
import { categoryFromId } from '@/app/groups/[groupId]/stats/category-utils'
import { CurrencyIcon } from '@/components/currency-icon'
import { ParticipantAvatar } from '@/components/participant-avatar'
import { useLocale } from '@/i18n/react'
import { getCurrency } from '@/lib/currency'
import {
  cn,
  formatCurrency,
  formatZonedDate,
  getCurrencyFromGroup,
} from '@/lib/utils'
import type { AppRouterOutput } from '@spliit/api/router'

export type SharedExpenseListItem =
  AppRouterOutput['sharedExpenses']['list']['sharedExpenses'][number]

/**
 * One row in a shared-expense timeline. Used by both the friend-ledger timeline
 * and the all-shared-expenses page, so the row always links to the
 * shared-expense detail (never to a group ledger detail) and formats amounts
 * from the shared ledger's own currency metadata.
 */
export const SharedExpenseListCard = memo(function SharedExpenseListCard({
  expense,
  accountTimeZone,
  testIdPrefix = 'shared-expense',
  showSharedBadge = true,
}: {
  expense: SharedExpenseListItem
  accountTimeZone: string
  testIdPrefix?: string
  showSharedBadge?: boolean
}) {
  const { t } = useTranslation(undefined, {
    keyPrefix: 'SharedExpenses.friendLedger',
  })
  const { t: tShared } = useTranslation(undefined, {
    keyPrefix: 'SharedExpenses',
  })
  const locale = useLocale()
  const currency = getCurrencyFromGroup(expense)
  const expenseTimeZone = expense.expenseTimeZone || accountTimeZone
  const names = expense.participants
    .map((participant) => participant.name)
    .join(', ')
  const hasPendingParticipant = expense.participants.some(
    (participant) => participant.pending,
  )
  const originalCurrency =
    expense.originalCurrency &&
    expense.originalCurrency !== expense.currencyCode
      ? getCurrency(expense.originalCurrency)
      : undefined
  const originalAmount =
    originalCurrency && expense.originalAmount != null
      ? formatCurrency(originalCurrency, expense.originalAmount, locale)
      : null
  const currencyLabel = expense.currencyCode ?? expense.currency

  return (
    <Link
      to="/shared-expenses/$sharedExpenseId"
      params={{ sharedExpenseId: expense.id }}
      data-testid={`${testIdPrefix}-${expense.id}`}
      className="motion-surface motion-surface-interactive flex min-w-0 items-stretch justify-between gap-2 px-4 py-4 text-sm text-foreground no-underline hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden focus-visible:ring-inset sm:rounded-lg sm:px-6"
    >
      <CategoryIcon
        category={categoryFromId(expense.categoryId)}
        className="me-2 mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
      />
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="min-w-0 font-medium break-words">
            {expense.title}
          </span>
          {showSharedBadge ? (
            <span className="inline-flex shrink-0 items-center rounded-full border bg-background/60 px-1.5 py-0.5 text-[10px] leading-none font-medium tracking-wide text-muted-foreground uppercase">
              {tShared('sharedBadge')}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span className="flex -space-x-1.5">
            {expense.participants.map((participant) => (
              <span
                key={participant.id}
                title={
                  participant.pending ? tShared('pendingInvite') : undefined
                }
              >
                <ParticipantAvatar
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
                  className={cn(
                    'ring-2 ring-card',
                    participant.pending && 'ring-amber-400',
                  )}
                />
              </span>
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
          {hasPendingParticipant ? (
            <span className="inline-flex shrink-0 items-center rounded-full border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] leading-none font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
              {tShared('pendingInvite')}
            </span>
          ) : null}
          {expense.yourShare != null && (
            <>
              <span aria-hidden>·</span>
              <span className="whitespace-nowrap">
                {t('yourShare', {
                  amount: formatCurrency(currency, expense.yourShare, locale),
                })}
              </span>
            </>
          )}
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-end">
        <div className="font-bold whitespace-nowrap tabular-nums">
          {formatCurrency(currency, expense.amount, locale)}
        </div>
        {originalAmount ? (
          <div className="mt-0.5 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
            {originalAmount}
          </div>
        ) : null}
        <div className="mt-0.5 flex items-center justify-end gap-1 text-[11px] whitespace-nowrap text-muted-foreground">
          {expense.currencyCode ? (
            <CurrencyIcon code={expense.currencyCode} className="h-3 w-auto" />
          ) : null}
          <span>{currencyLabel}</span>
        </div>
      </div>
      <ChevronRight
        className="pointer-events-none hidden h-4 w-4 self-center text-muted-foreground sm:flex rtl:rotate-180"
        aria-hidden="true"
      />
    </Link>
  )
})
