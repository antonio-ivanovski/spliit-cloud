import { useId, useMemo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge } from '@/components/ui/badge'
import { useLocale } from '@/i18n/react'
import { formatCurrency, getCurrencyFromGroup } from '@/lib/utils'

import {
  buildSharedExpenseFxEditImpact,
  type SharedExpenseFxChangeStatus,
} from './edit-impact'
import { useSharedExpenseFxMessages } from './fx-messages'
import {
  formatFxRateDateLine,
  formatFxRateValue,
  formatFxSnapshotSource,
  participantName,
} from './fx-ui'
import {
  formatSharedExpenseCurrencyLabel,
  type SharedExpenseFxCurrency,
  type SharedExpenseFxLeg,
  type SharedExpenseFxParticipant,
  type SharedExpenseFxPreviewData,
  type SharedExpenseFxSnapshot,
} from './types'

type ImpactStatus = 'loading' | 'unavailable' | 'waiting' | 'ready'

function impactStatusLabel(
  status: SharedExpenseFxChangeStatus,
  t: ReturnType<typeof useSharedExpenseFxMessages>,
): string {
  switch (status) {
    case 'changed':
      return t('fx.impact.status.changed')
    case 'added':
      return t('fx.impact.status.added')
    case 'removed':
      return t('fx.impact.status.removed')
  }
}

function impactStatusVariant(status: SharedExpenseFxChangeStatus) {
  if (status === 'added') return 'default' as const
  if (status === 'removed') return 'outline' as const
  return 'secondary' as const
}

function formatLegAmount(
  leg: SharedExpenseFxLeg,
  originalCurrency: SharedExpenseFxCurrency,
  locale: string,
): string {
  const currency = leg.destination
    ? getCurrencyFromGroup(leg.destination)
    : getCurrencyFromGroup(originalCurrency)
  return formatCurrency(currency, leg.convertedAmount, locale)
}

function snapshotSummary(
  snapshot: SharedExpenseFxSnapshot,
  locale: string,
  t: ReturnType<typeof useSharedExpenseFxMessages>,
): string {
  const rateLine = t('fx.rate', {
    from: formatSharedExpenseCurrencyLabel(snapshot.from),
    rate: formatFxRateValue(snapshot.rate, locale),
    to: formatSharedExpenseCurrencyLabel(snapshot.to),
  })
  return `${rateLine} · ${formatFxSnapshotSource(snapshot, t)} · ${formatFxRateDateLine(snapshot, t)}`
}

export function FxEditImpactSection({
  status,
  baseline,
  current,
  participants,
}: {
  status: ImpactStatus
  baseline?: SharedExpenseFxPreviewData | null
  current?: SharedExpenseFxPreviewData | null
  participants: readonly SharedExpenseFxParticipant[]
}) {
  const t = useSharedExpenseFxMessages()
  const headingId = useId()
  const { t: tShared } = useTranslation(undefined, {
    keyPrefix: 'SharedExpenses',
  })
  const locale = useLocale()
  const unknown = tShared('debts.unknownParticipant')
  const participantById = useMemo(
    () =>
      new Map(participants.map((participant) => [participant.id, participant])),
    [participants],
  )
  const impact = useMemo(() => {
    if (!baseline || !current) return null
    return buildSharedExpenseFxEditImpact({
      before: baseline,
      after: current,
      participants,
    })
  }, [baseline, current, participants])

  let body: ReactNode
  if (status === 'loading') {
    body = (
      <p className="text-sm text-muted-foreground">{t('fx.impact.loading')}</p>
    )
  } else if (status === 'unavailable' || !impact || !baseline || !current) {
    body = (
      <p className="text-sm text-muted-foreground">
        {t('fx.impact.unavailable')}
      </p>
    )
  } else if (status === 'waiting') {
    body = (
      <p className="text-sm text-muted-foreground">{t('fx.impact.waiting')}</p>
    )
  } else if (impact.legs.length === 0 && impact.rates.length === 0) {
    body = (
      <p className="text-sm text-muted-foreground">
        {t('fx.impact.noChanges')}
      </p>
    )
  } else {
    body = (
      <div className="space-y-3">
        {impact.legs.length > 0 ? (
          <div className="space-y-1.5">
            <h5 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
              {t('fx.impact.debtsTitle')}
            </h5>
            <ul className="space-y-2">
              {impact.legs.map((row) => {
                const leg = row.after ?? row.before!
                const beforeOriginal = row.before
                  ? formatCurrency(
                      getCurrencyFromGroup(baseline.originalCurrency),
                      row.before.amount,
                      locale,
                    )
                  : null
                const afterOriginal = row.after
                  ? formatCurrency(
                      getCurrencyFromGroup(current.originalCurrency),
                      row.after.amount,
                      locale,
                    )
                  : null
                const beforeConverted = row.before
                  ? formatLegAmount(
                      row.before,
                      baseline.originalCurrency,
                      locale,
                    )
                  : null
                const afterConverted = row.after
                  ? formatLegAmount(row.after, current.originalCurrency, locale)
                  : null
                const pendingNameLabel =
                  row.pendingNames.length > 0
                    ? row.pendingNames.join(', ')
                    : unknown
                return (
                  <li
                    key={row.key}
                    className="rounded-md border bg-muted/20 px-3 py-2.5 text-sm"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={impactStatusVariant(row.status)}>
                        {impactStatusLabel(row.status, t)}
                      </Badge>
                      {row.pending ? (
                        <Badge variant="warning">{t('fx.pending.badge')}</Badge>
                      ) : null}
                      <span className="font-medium">
                        {t('fx.impact.pair', {
                          from: participantName(
                            leg.from,
                            participantById,
                            unknown,
                          ),
                          to: participantName(leg.to, participantById, unknown),
                        })}
                      </span>
                    </div>
                    <dl className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-xs">
                      <dt className="text-muted-foreground">
                        {t('fx.impact.original')}
                      </dt>
                      <dd className="tabular-nums">
                        {beforeOriginal ?? '—'} → {afterOriginal ?? '—'}
                      </dd>
                      <dt className="text-muted-foreground">
                        {t('fx.impact.converted')}
                      </dt>
                      <dd className="tabular-nums">
                        {beforeConverted ?? '—'} → {afterConverted ?? '—'}
                      </dd>
                    </dl>
                    {row.pending ? (
                      <p className="mt-1 text-xs text-amber-800 dark:text-amber-200">
                        {t('fx.pending.hint', { name: pendingNameLabel })}
                      </p>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          </div>
        ) : null}

        {impact.rates.length > 0 ? (
          <div className="space-y-1.5">
            <h5 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
              {t('fx.impact.ratesTitle')}
            </h5>
            <ul className="space-y-2">
              {impact.rates.map((row) => {
                const snapshot = row.after ?? row.before!
                const beforeValue = row.before
                  ? snapshotSummary(row.before, locale, t)
                  : t('fx.impact.none')
                const afterValue = row.after
                  ? snapshotSummary(row.after, locale, t)
                  : t('fx.impact.none')
                return (
                  <li
                    key={row.key}
                    className="rounded-md border bg-muted/20 px-3 py-2.5 text-sm"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={impactStatusVariant(row.status)}>
                        {impactStatusLabel(row.status, t)}
                      </Badge>
                      <span className="font-mono text-xs font-semibold">
                        {formatSharedExpenseCurrencyLabel(snapshot.to)}
                      </span>
                    </div>
                    <p className="mt-1 text-xs tabular-nums">
                      {t('fx.impact.before', { value: beforeValue })}
                    </p>
                    <p className="text-xs tabular-nums">
                      {t('fx.impact.after', { value: afterValue })}
                    </p>
                  </li>
                )
              })}
            </ul>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <section
      className="space-y-2"
      aria-labelledby={headingId}
      data-testid="shared-expense-fx-impact"
    >
      <div className="space-y-1">
        <h4 id={headingId} className="text-sm font-semibold text-foreground">
          {t('fx.impact.title')}
        </h4>
        <p className="text-xs text-muted-foreground">
          {t('fx.impact.description')}
        </p>
      </div>
      {body}
    </section>
  )
}
