import { ArrowRight } from 'lucide-react'
import { useId, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { CurrencyRateProviderAttribution } from '@/components/currency-rate-provider-attribution'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useLocale } from '@/i18n/react'
import {
  cn,
  formatCurrency,
  formatNumber,
  getCurrencyFromGroup,
} from '@/lib/utils'

import { useSharedExpenseFxMessages } from './fx-messages'
import {
  formatSharedExpenseCurrencyLabel,
  isPendingAcceptanceLeg,
  isSameSharedExpenseCurrency,
  pendingParticipantNamesForLeg,
  type SharedExpenseFxCurrency,
  type SharedExpenseFxDestinationGroup,
  type SharedExpenseFxLeg,
  type SharedExpenseFxParticipant,
  type SharedExpenseFxSnapshot,
} from './types'

export function formatFxRateValue(rate: number, locale: string): string {
  return formatNumber(rate, locale, { maximumFractionDigits: 8 })
}

export function formatFxSnapshotSource(
  snapshot: SharedExpenseFxSnapshot,
  t: ReturnType<typeof useSharedExpenseFxMessages>,
): string {
  return snapshot.source === 'CUSTOM'
    ? t('fx.source.manual')
    : t('fx.source.market')
}

export function formatFxRateDateLine(
  snapshot: SharedExpenseFxSnapshot,
  t: ReturnType<typeof useSharedExpenseFxMessages>,
): string {
  const date = t('fx.rateDate', { date: snapshot.asOfDate })
  if (snapshot.lookupDate === snapshot.asOfDate) return date
  return `${date} · ${t('fx.lookupDate', { date: snapshot.lookupDate })}`
}

export function formatFxAmount(
  currency: SharedExpenseFxCurrency,
  amount: number,
  locale: string,
): string {
  return formatCurrency(getCurrencyFromGroup(currency), amount, locale)
}

export function participantName(
  participantId: string,
  participantById: ReadonlyMap<string, SharedExpenseFxParticipant>,
  unknownLabel: string,
): string {
  return participantById.get(participantId)?.name ?? unknownLabel
}

export function FxDebtRow({
  leg,
  destinationCurrency,
  originalCurrency,
  participantById,
  currentParticipantId,
}: {
  leg: SharedExpenseFxLeg
  destinationCurrency: SharedExpenseFxCurrency | null
  originalCurrency: SharedExpenseFxCurrency
  participantById: ReadonlyMap<string, SharedExpenseFxParticipant>
  currentParticipantId?: string | null
}) {
  const { t: tShared } = useTranslation(undefined, {
    keyPrefix: 'SharedExpenses',
  })
  const t = useSharedExpenseFxMessages()
  const locale = useLocale()
  const unknown = tShared('debts.unknownParticipant')
  const originalAmount = formatFxAmount(originalCurrency, leg.amount, locale)
  const toName = participantName(leg.to, participantById, unknown)
  const fromName = participantName(leg.from, participantById, unknown)

  let description: string
  if (
    currentParticipantId &&
    leg.to === currentParticipantId &&
    leg.from !== currentParticipantId
  ) {
    description = tShared('debts.owesYou', {
      name: fromName,
      amount: originalAmount,
    })
  } else if (
    currentParticipantId &&
    leg.from === currentParticipantId &&
    leg.to !== currentParticipantId
  ) {
    description = tShared('debts.youOwe', {
      name: toName,
      amount: originalAmount,
    })
  } else {
    description = tShared('debts.owesOther', {
      from: fromName,
      to: toName,
      amount: originalAmount,
    })
  }

  const convertedAmount = destinationCurrency
    ? formatFxAmount(destinationCurrency, leg.convertedAmount, locale)
    : null

  return (
    <li className="flex flex-col gap-1 px-4 py-2.5 text-sm sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
      <span className="min-w-0 break-words">{description}</span>
      {destinationCurrency && convertedAmount ? (
        <span className="shrink-0 font-semibold whitespace-nowrap tabular-nums">
          <ArrowRight
            className="me-1 inline h-3.5 w-3.5 text-muted-foreground"
            aria-hidden="true"
          />
          <span className="sr-only">
            {t('fx.convertedTo', { amount: convertedAmount })}
          </span>
          <span aria-hidden="true">{convertedAmount}</span>
        </span>
      ) : null}
    </li>
  )
}

function RateSourceBadge({
  snapshot,
  identity,
  unavailable,
}: {
  snapshot: SharedExpenseFxSnapshot | null
  identity: boolean
  unavailable: boolean
}) {
  const t = useSharedExpenseFxMessages()
  if (unavailable) {
    return (
      <Badge
        variant="outline"
        className="border-destructive/40 text-destructive"
      >
        {t('fx.source.unavailable')}
      </Badge>
    )
  }
  if (identity) {
    return <Badge variant="outline">{t('fx.source.sameCurrency')}</Badge>
  }
  if (!snapshot) return null
  if (snapshot.source === 'CUSTOM') {
    return (
      <Badge
        variant="outline"
        className="border-primary/40 bg-primary/5 text-foreground"
      >
        {t('fx.source.manual')}
      </Badge>
    )
  }
  return <Badge variant="secondary">{t('fx.source.market')}</Badge>
}

function FxRateDetails({ snapshot }: { snapshot: SharedExpenseFxSnapshot }) {
  const t = useSharedExpenseFxMessages()
  const locale = useLocale()
  const from = formatSharedExpenseCurrencyLabel(snapshot.from)
  const to = formatSharedExpenseCurrencyLabel(snapshot.to)
  return (
    <>
      <p className="font-mono text-sm text-foreground tabular-nums">
        {t('fx.rate', {
          from,
          rate: formatFxRateValue(snapshot.rate, locale),
          to,
        })}
      </p>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        {snapshot.source === 'EXCHANGE' &&
        snapshot.providerSources &&
        snapshot.providerSources.length > 0 ? (
          <CurrencyRateProviderAttribution
            sources={snapshot.providerSources}
            via={snapshot.via}
            className="text-xs"
          />
        ) : null}
        <span>{formatFxRateDateLine(snapshot, t)}</span>
      </div>
    </>
  )
}

export function FxDestinationLane({
  group,
  originalCurrency,
  participants,
  currentParticipantId,
  mode,
  manualValue,
  manualInvalid = false,
  onManualChange,
  onManualReset,
  manualDisabled = false,
}: {
  group: SharedExpenseFxDestinationGroup
  originalCurrency: SharedExpenseFxCurrency
  participants: readonly SharedExpenseFxParticipant[]
  currentParticipantId?: string | null
  mode: 'live' | 'stored'
  manualValue?: string
  manualInvalid?: boolean
  onManualChange?: (raw: string) => void
  onManualReset?: () => void
  manualDisabled?: boolean
}) {
  const t = useSharedExpenseFxMessages()
  const locale = useLocale()
  const inputId = useId()
  const hintId = `${inputId}-hint`
  const participantById = useMemo(
    () =>
      new Map(participants.map((participant) => [participant.id, participant])),
    [participants],
  )

  const { destination, snapshot, legs } = group
  const pendingLegs = legs.filter((leg) =>
    isPendingAcceptanceLeg(leg, participantById),
  )
  const pendingNames = [
    ...new Set(
      pendingLegs.flatMap((leg) =>
        pendingParticipantNamesForLeg(leg, participants),
      ),
    ),
  ]
  const pendingNameLabel =
    pendingNames.length > 0 ? pendingNames.join(', ') : t('fx.pending.badge')

  if (!destination) {
    return (
      <section
        className="overflow-hidden rounded-lg border bg-card"
        data-testid="shared-expense-fx-destination-none"
      >
        <header className="flex flex-col gap-1.5 border-b bg-muted/25 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-semibold text-foreground">
              {t('fx.destination.none')}
            </h4>
            {pendingLegs.length > 0 ? (
              <Badge variant="warning">{t('fx.pending.badge')}</Badge>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            {t('fx.destination.noneDescription')}
          </p>
          {pendingLegs.length > 0 ? (
            <p className="text-xs text-amber-800 dark:text-amber-200">
              {t('fx.pending.hint', { name: pendingNameLabel })}
            </p>
          ) : null}
        </header>
        {legs.length > 0 ? (
          <ul className="divide-y">
            {legs.map((leg, index) => (
              <FxDebtRow
                key={`${leg.from}-${leg.to}-${index}`}
                leg={leg}
                destinationCurrency={null}
                originalCurrency={originalCurrency}
                participantById={participantById}
                currentParticipantId={currentParticipantId}
              />
            ))}
          </ul>
        ) : null}
      </section>
    )
  }

  const identity =
    snapshot == null &&
    isSameSharedExpenseCurrency(destination, originalCurrency)
  const unavailable = mode === 'live' && snapshot == null && !identity
  const fromCurrency = snapshot?.from ?? originalCurrency
  const fromLabel = formatSharedExpenseCurrencyLabel(fromCurrency)
  const toLabel = formatSharedExpenseCurrencyLabel(destination)
  const manualRaw = manualValue ?? ''
  const showControls = mode === 'live' && !identity

  return (
    <section
      className="overflow-hidden rounded-lg border bg-card"
      data-testid={`shared-expense-fx-destination-${group.key}`}
    >
      <header className="flex flex-col gap-3 border-b bg-muted/25 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="font-mono text-xs font-semibold tracking-wide text-foreground">
              {fromLabel} → {toLabel}
            </h4>
            <RateSourceBadge
              snapshot={snapshot}
              identity={identity}
              unavailable={unavailable}
            />
          </div>
          {snapshot ? <FxRateDetails snapshot={snapshot} /> : null}
          {unavailable ? (
            <p className="text-sm text-muted-foreground">
              {t('fx.manualRequired', { code: toLabel })}
            </p>
          ) : null}
        </div>

        {showControls ? (
          <div className="flex w-full flex-col gap-1.5 sm:w-auto sm:items-end">
            <div className="flex items-center gap-2">
              <Label
                htmlFor={inputId}
                className="text-xs font-medium text-muted-foreground"
              >
                {t('fx.manualRateLabel', { code: toLabel })}
              </Label>
              <Input
                id={inputId}
                type="number"
                inputMode="decimal"
                step="any"
                min="0"
                value={manualRaw}
                placeholder={
                  snapshot ? formatFxRateValue(snapshot.rate, locale) : ''
                }
                aria-invalid={manualInvalid ? true : undefined}
                aria-describedby={hintId}
                disabled={manualDisabled}
                onChange={(event) => onManualChange?.(event.target.value)}
                className={cn(
                  'h-9 w-28 font-mono text-sm tabular-nums',
                  manualInvalid &&
                    'border-destructive focus-visible:ring-destructive',
                )}
              />
              {manualRaw !== '' ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-9 px-2 text-xs"
                  aria-label={t('fx.resetRateAria', { code: toLabel })}
                  disabled={manualDisabled}
                  onClick={onManualReset}
                >
                  {t('fx.resetRate')}
                </Button>
              ) : null}
            </div>
            <p
              id={hintId}
              role={manualInvalid ? 'alert' : undefined}
              className={cn(
                'text-xs',
                manualInvalid ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              {manualInvalid
                ? t('fx.manualRateInvalid')
                : t('fx.manualRateHint')}
            </p>
          </div>
        ) : null}
      </header>
      {legs.length > 0 ? (
        <ul className="divide-y">
          {legs.map((leg, index) => (
            <FxDebtRow
              key={`${leg.from}-${leg.to}-${index}`}
              leg={leg}
              destinationCurrency={destination}
              originalCurrency={originalCurrency}
              participantById={participantById}
              currentParticipantId={currentParticipantId}
            />
          ))}
        </ul>
      ) : null}
    </section>
  )
}
