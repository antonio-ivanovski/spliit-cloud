import { Link } from '@tanstack/react-router'
import { ArrowUpRight, CheckCircle2, Info, Scale } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { useLocale } from '@/i18n/react'
import { cn, formatCurrency, getCurrencyFromGroup } from '@/lib/utils'
import { trpc } from '@/trpc/client'
import type { AppRouterOutput } from '@spliit/api/router'

export type SharedExpenseSettlementAwarenessData =
  AppRouterOutput['sharedExpenses']['settlementAwareness']

type SettlementPair = SharedExpenseSettlementAwarenessData['pairs'][number]
type SettlementFriendLedger = NonNullable<SettlementPair['friendLedger']>

function ledgerTone(friendLedger: SettlementFriendLedger | null) {
  if (!friendLedger) return 'missing' as const
  if (friendLedger.settled === true) return 'settled' as const
  if (friendLedger.settled === false) return 'unsettled' as const
  return 'unknown' as const
}

const TONE_SPINE: Record<ReturnType<typeof ledgerTone>, string> = {
  settled: 'bg-emerald-500/80 dark:bg-emerald-400/80',
  unsettled: 'bg-amber-500/80 dark:bg-amber-400/80',
  unknown: 'bg-muted-foreground/40',
  missing: 'bg-muted-foreground/20',
}

/**
 * Settlement awareness for a shared expense detail. Only the caller's own pairs
 * are fetched; each pair links directly to the corresponding friend ledger
 * balances so users can inspect or settle the whole ledger there.
 */
export function SharedExpenseSettlementAwareness({
  sharedExpenseId,
  className,
}: {
  sharedExpenseId: string
  className?: string
}) {
  const { t } = useTranslation(undefined, {
    keyPrefix: 'SharedExpenses.settlementAwareness',
  })
  const locale = useLocale()

  const query = trpc.sharedExpenses.settlementAwareness.useQuery(
    { sharedExpenseId },
    { retry: false },
  )
  const data = query.data
  if (query.error || query.isError || !data || data.pairs.length === 0) {
    return null
  }

  const sharedCurrency = getCurrencyFromGroup(data)
  const formatShared = (amount: number) =>
    formatCurrency(sharedCurrency, amount, locale)
  const issueText = (issue: SettlementFriendLedger['projectionIssue']) => {
    if (issue === 'MISSING_FX_SNAPSHOT') return t('unknownMissingFx')
    if (issue === 'PAIR_LEDGER_PROJECTION_UNAVAILABLE') {
      return t('unknownProjection')
    }
    return null
  }

  return (
    <section
      className={cn('space-y-3 border-t pt-4', className)}
      aria-labelledby="shared-expense-settlement-title"
      data-testid="shared-expense-settlement-awareness"
    >
      <div className="flex items-center gap-1.5">
        <Scale
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <h2
          id="shared-expense-settlement-title"
          className="text-xs font-medium tracking-wide text-muted-foreground uppercase"
        >
          {t('title')}
        </h2>
      </div>

      <ul className="space-y-2">
        {data.pairs.map((pair) => {
          const friendLedger = pair.friendLedger
          const tone = ledgerTone(friendLedger)
          const ledgerCurrency = friendLedger
            ? getCurrencyFromGroup(friendLedger)
            : null
          const issue = friendLedger
            ? issueText(friendLedger.projectionIssue)
            : null
          const ledgerAmount =
            friendLedger && ledgerCurrency
              ? formatCurrency(
                  ledgerCurrency,
                  Math.abs(friendLedger.net),
                  locale,
                )
              : ''
          const ledgerLinkLabel = friendLedger
            ? friendLedger.pending
              ? t('openPendingLedgerLabel', { name: pair.name })
              : t('openLedgerLabel', { name: pair.name })
            : null
          const ledgerLinkText = friendLedger
            ? friendLedger.pending
              ? t('openPendingLedger')
              : t('openLedger')
            : null

          return (
            <li
              key={pair.participantId}
              className="relative overflow-hidden rounded-lg border bg-muted/20 px-4 py-3 ps-5"
              data-testid={`shared-expense-settlement-pair-${pair.participantId}`}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'absolute inset-y-0 start-0 w-1',
                  TONE_SPINE[tone],
                )}
              />
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-medium">
                      {pair.name}
                    </span>
                    {pair.pending && (
                      <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] leading-none font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
                        {t('pendingBadge')}
                      </span>
                    )}
                  </div>

                  {(pair.obligations.peerOwesYou > 0 ||
                    pair.obligations.youOwe > 0) && (
                    <div className="space-y-0.5 text-sm text-muted-foreground">
                      {pair.obligations.peerOwesYou > 0 && (
                        <p>
                          {t('thisExpenseOwesYou', {
                            name: pair.name,
                            amount: formatShared(pair.obligations.peerOwesYou),
                          })}
                        </p>
                      )}
                      {pair.obligations.youOwe > 0 && (
                        <p>
                          {t('thisExpenseYouOwe', {
                            name: pair.name,
                            amount: formatShared(pair.obligations.youOwe),
                          })}
                        </p>
                      )}
                    </div>
                  )}

                  {!friendLedger ? (
                    <p className="text-sm text-muted-foreground">
                      {t('ledgerUnavailable', { name: pair.name })}
                    </p>
                  ) : friendLedger.settled === true ? (
                    <p className="flex items-center gap-1.5 text-sm font-medium text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2
                        className="size-4 shrink-0"
                        aria-hidden="true"
                      />
                      <span>{t('ledgerSettled', { name: pair.name })}</span>
                    </p>
                  ) : friendLedger.settled === false ? (
                    <p className="text-sm font-medium">
                      {friendLedger.net > 0
                        ? t('ledgerOwesYou', {
                            name: pair.name,
                            amount: ledgerAmount,
                          })
                        : t('ledgerYouOwe', {
                            name: pair.name,
                            amount: ledgerAmount,
                          })}
                    </p>
                  ) : (
                    <div className="space-y-0.5">
                      <p className="text-sm font-medium">
                        {t('ledgerUnknown', { name: pair.name })}
                      </p>
                      {issue && (
                        <p className="text-xs text-muted-foreground">{issue}</p>
                      )}
                    </div>
                  )}

                  {friendLedger && friendLedger.settled !== null && issue && (
                    <p className="text-xs text-muted-foreground">{issue}</p>
                  )}
                  {friendLedger?.pending && (
                    <p className="text-xs text-muted-foreground">
                      {t('pendingNote')}
                    </p>
                  )}
                </div>

                {friendLedger && (
                  <Link
                    to="/groups/$groupId/balances"
                    params={{ groupId: friendLedger.groupId }}
                    aria-label={ledgerLinkLabel ?? undefined}
                    data-testid={`shared-expense-settlement-ledger-${pair.participantId}`}
                    className="inline-flex min-h-9 shrink-0 items-center gap-1.5 self-start rounded-md border border-input bg-background px-3 py-1.5 text-sm font-medium text-foreground no-underline transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-hidden"
                  >
                    <span>{ledgerLinkText}</span>
                    <ArrowUpRight
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                  </Link>
                )}
              </div>
            </li>
          )
        })}
      </ul>

      <p
        role="note"
        className="flex items-start gap-1.5 rounded-lg bg-muted/30 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
      >
        <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span>{t('scopeNote')}</span>
      </p>
    </section>
  )
}
