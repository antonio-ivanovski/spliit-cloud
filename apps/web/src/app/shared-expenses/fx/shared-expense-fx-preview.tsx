import { keepPreviousData } from '@tanstack/react-query'
import { Loader2, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useDebounce } from 'use-debounce'

import { CurrencySelector } from '@/components/currency-selector'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { useCurrencies } from '@/lib/currency'
import { useOnlineStatus } from '@/lib/use-online-status'
import { cn } from '@/lib/utils'
import { trpc } from '@/trpc/client'

import { matchSharedExpenseFxFriendDestinations } from './fallback-destinations'
import { FxEditImpactSection } from './fx-edit-impact'
import { useSharedExpenseFxMessages } from './fx-messages'
import { FxDestinationLane } from './fx-ui'
import {
  buildDestinationGroups,
  filterRemovedSharedExpenseFxObligations,
  groupsFromDestinations,
  isIdentityOnlySharedExpenseFxPreview,
  isProviderUnavailableFxError,
  isSameSharedExpenseCurrency,
  isValidSharedExpenseFxObligation,
  mergeSharedExpenseFxCurrencies,
  sharedExpenseCurrencyFromCode,
  sharedExpenseCurrencyKey,
  toSharedExpenseFxDateIso,
  type SharedExpenseFxCurrency,
  type SharedExpenseFxEditBaselineInput,
  type SharedExpenseFxManualRate,
  type SharedExpenseFxObligation,
  type SharedExpenseFxOverrideEntry,
  type SharedExpenseFxParticipant,
  type SharedExpenseFxPreviewData,
  type SharedExpenseFxPreviewState,
  type SharedExpenseFxPreviewStatus,
} from './types'

const DEBOUNCE_MS = 300
const PREVIEW_STALE_TIME_MS = 60_000
const BASELINE_STALE_TIME_MS = 300_000
const FRIEND_DESTINATIONS_STALE_TIME_MS = 60_000

type PreviewQueryInput = {
  sharedExpenseId: string
  expenseDate: Date
  originalCurrencyCode: string
  obligations: SharedExpenseFxObligation[]
  manualRates?: SharedExpenseFxManualRate[]
}

const DISABLED_PREVIEW_QUERY_INPUT: PreviewQueryInput = {
  sharedExpenseId: '',
  expenseDate: new Date(0),
  originalCurrencyCode: '',
  obligations: [],
}

function parsePreviewQueryInput(key: string): PreviewQueryInput {
  const raw = JSON.parse(key) as Omit<PreviewQueryInput, 'expenseDate'> & {
    expenseDate: string
  }
  return { ...raw, expenseDate: new Date(raw.expenseDate) }
}

function parseManualRate(raw: string): { rate: number | null; valid: boolean } {
  const trimmed = raw.trim()
  if (trimmed === '') return { rate: null, valid: true }
  const rate = Number(trimmed)
  if (!Number.isFinite(rate) || rate <= 0) return { rate: null, valid: false }
  return { rate, valid: true }
}

function buildBaselineInput(
  baseline: SharedExpenseFxEditBaselineInput | null | undefined,
  sharedExpenseId: string,
  participants: readonly SharedExpenseFxParticipant[],
): PreviewQueryInput | null {
  if (!baseline) return null
  const expenseDate = toSharedExpenseFxDateIso(baseline.expenseDate)
  const originalCurrencyCode = baseline.originalCurrencyCode.trim()
  const baselineSharedExpenseId =
    baseline.sharedExpenseId?.trim() || sharedExpenseId.trim()
  const obligations = filterRemovedSharedExpenseFxObligations(
    baseline.obligations,
    participants,
  )
  if (
    !expenseDate ||
    originalCurrencyCode.length === 0 ||
    originalCurrencyCode.length > 16 ||
    baselineSharedExpenseId.length === 0 ||
    !obligations.every(isValidSharedExpenseFxObligation)
  ) {
    return null
  }
  return {
    sharedExpenseId: baselineSharedExpenseId,
    expenseDate: new Date(expenseDate),
    originalCurrencyCode,
    obligations,
  }
}

function jsonKey(value: unknown): string | null {
  return value == null ? null : JSON.stringify(value)
}

export type SharedExpenseFxPreviewProps = {
  sharedExpenseId: string
  /** Must match the Date submitted as the expense date for this save. */
  expenseDate: Date | string
  originalCurrencyCode: string
  /** Live pairwise obligations in original-currency minor units. */
  obligations: readonly SharedExpenseFxObligation[]
  participants: readonly SharedExpenseFxParticipant[]
  currentParticipantId?: string | null
  /**
   * Destination currencies known before a live preview succeeds. Allows manual
   * rate entry when the provider is unavailable on first load.
   */
  fallbackDestinations?: readonly SharedExpenseFxCurrency[]
  /** Old unfilled values for the explicit edit impact comparison. */
  editBaseline?: SharedExpenseFxEditBaselineInput | null
  /** Called with the current manual rates and whether the form can save. */
  onChange?: (state: SharedExpenseFxPreviewState) => void
  className?: string
}

/**
 * Live converted-debt preview with per-destination rate provenance and manual
 * overrides. Inputs are debounced before previewFx runs; parent receives the
 * positive manualRates to persist and a valid flag that stays false until the
 * preview settles for the current inputs.
 */
export function SharedExpenseFxPreview({
  sharedExpenseId,
  expenseDate,
  originalCurrencyCode,
  obligations,
  participants,
  currentParticipantId = null,
  fallbackDestinations = [],
  editBaseline = null,
  onChange,
  className,
}: SharedExpenseFxPreviewProps) {
  const t = useSharedExpenseFxMessages()
  const isOnline = useOnlineStatus()
  const currencies = useCurrencies('')
  const headingId = useId()
  const destinationPickerId = useId()
  const destinationPickerHintId = `${destinationPickerId}-hint`
  const onChangeRef = useRef(onChange)
  const [overrides, setOverrides] = useState<
    Record<string, SharedExpenseFxOverrideEntry>
  >({})
  const [manualDestinations, setManualDestinations] = useState<
    SharedExpenseFxCurrency[]
  >([])
  const [lastPreview, setLastPreview] =
    useState<SharedExpenseFxPreviewData | null>(null)

  const expenseDateIso = toSharedExpenseFxDateIso(expenseDate)
  const trimmedCurrencyCode = originalCurrencyCode.trim()
  const currencyCodeValid =
    trimmedCurrencyCode.length > 0 && trimmedCurrencyCode.length <= 16
  const activeObligations = filterRemovedSharedExpenseFxObligations(
    obligations,
    participants,
  )
  const obligationsEmpty = activeObligations.length === 0
  const obligationsValid = activeObligations.every(
    isValidSharedExpenseFxObligation,
  )
  const baseInputValid =
    sharedExpenseId.trim().length > 0 &&
    expenseDateIso != null &&
    currencyCodeValid &&
    obligationsValid
  const normalizedObligations = activeObligations

  const parsedOverrides = Object.entries(overrides).map(([key, entry]) => {
    const parsed = parseManualRate(entry.raw)
    return { key, ...entry, ...parsed }
  })
  const queryManualRates = parsedOverrides
    .filter((entry) => entry.valid && entry.rate != null)
    .map((entry) => ({ destination: entry.destination, rate: entry.rate! }))
    .toSorted((left, right) =>
      sharedExpenseCurrencyKey(left.destination).localeCompare(
        sharedExpenseCurrencyKey(right.destination),
      ),
    )
  const baselineCandidate = buildBaselineInput(
    editBaseline,
    sharedExpenseId,
    participants,
  )
  const baselineKey = jsonKey(baselineCandidate)
  const baselineQueryInput = useMemo(
    () => (baselineKey ? parsePreviewQueryInput(baselineKey) : null),
    [baselineKey],
  )
  const baselineQuery = trpc.sharedExpenses.previewFx.useQuery(
    baselineQueryInput ?? DISABLED_PREVIEW_QUERY_INPUT,
    {
      enabled: isOnline && baselineQueryInput !== null && !obligationsEmpty,
      retry: false,
      refetchOnWindowFocus: false,
      staleTime: BASELINE_STALE_TIME_MS,
    },
  )
  const baselineDataKey = jsonKey(baselineQuery.data)
  const baselineData = useMemo<SharedExpenseFxPreviewData | null>(
    () =>
      baselineDataKey
        ? (JSON.parse(baselineDataKey) as SharedExpenseFxPreviewData)
        : null,
    [baselineDataKey],
  )

  const currentQueryInput: PreviewQueryInput | null =
    baseInputValid && !obligationsEmpty && expenseDateIso
      ? {
          sharedExpenseId,
          expenseDate: new Date(expenseDateIso),
          originalCurrencyCode: trimmedCurrencyCode,
          obligations: normalizedObligations,
          ...(queryManualRates.length > 0
            ? { manualRates: queryManualRates }
            : {}),
        }
      : null
  const currentKey = jsonKey(currentQueryInput)
  const [debouncedKey] = useDebounce(currentKey, DEBOUNCE_MS)
  const waitingForDebounce = currentKey !== debouncedKey
  const debouncedQueryInput = useMemo(
    () => (debouncedKey ? parsePreviewQueryInput(debouncedKey) : null),
    [debouncedKey],
  )
  const queryEnabled =
    isOnline &&
    baseInputValid &&
    !obligationsEmpty &&
    debouncedQueryInput !== null &&
    !waitingForDebounce

  const query = trpc.sharedExpenses.previewFx.useQuery(
    debouncedQueryInput ?? DISABLED_PREVIEW_QUERY_INPUT,
    {
      enabled: queryEnabled,
      retry: false,
      refetchOnWindowFocus: false,
      staleTime: PREVIEW_STALE_TIME_MS,
      placeholderData: keepPreviousData,
    },
  )
  const previewDataKey = jsonKey(query.data)
  const previewData = useMemo<SharedExpenseFxPreviewData | null>(
    () =>
      previewDataKey
        ? (JSON.parse(previewDataKey) as SharedExpenseFxPreviewData)
        : null,
    [previewDataKey],
  )

  useEffect(() => {
    if (!previewData) return
    // oxlint-disable-next-line react/set-state-in-effect -- retain the last good preview across debounce/refetch failures without clearing inputs.
    setLastPreview((current) =>
      current === previewData ? current : previewData,
    )
  }, [previewData])

  const displayPreview = previewData ?? lastPreview
  const fallbackOriginalCurrency = sharedExpenseCurrencyFromCode(
    trimmedCurrencyCode || 'USD',
  )

  const shouldLoadFriendDestinations =
    isOnline && baseInputValid && !obligationsEmpty && query.isError
  const friendsQuery = trpc.sharedExpenses.friends.useQuery(undefined, {
    enabled: shouldLoadFriendDestinations,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: FRIEND_DESTINATIONS_STALE_TIME_MS,
  })
  const friendMatch = matchSharedExpenseFxFriendDestinations({
    friends: friendsQuery.data?.friends ?? [],
    participants,
  })
  const friendFallbackDestinations = friendMatch.relevantDestinations.filter(
    (destination) =>
      !isSameSharedExpenseCurrency(destination, fallbackOriginalCurrency),
  )
  const manualFallbackDestinations = manualDestinations.filter(
    (destination) =>
      !isSameSharedExpenseCurrency(destination, fallbackOriginalCurrency),
  )
  const knownDestinations = mergeSharedExpenseFxCurrencies(
    previewData?.snapshots.map((snapshot) => snapshot.to),
    lastPreview?.snapshots.map((snapshot) => snapshot.to),
    baselineData?.snapshots.map((snapshot) => snapshot.to),
    fallbackDestinations,
    friendFallbackDestinations,
    manualFallbackDestinations,
  )
  const knownDestinationKeys = new Set(
    knownDestinations.map(sharedExpenseCurrencyKey),
  )
  const invalidOverride = parsedOverrides.some(
    (entry) => !entry.valid && knownDestinationKeys.has(entry.key),
  )

  const status: SharedExpenseFxPreviewStatus = obligationsEmpty
    ? 'empty'
    : !baseInputValid || invalidOverride
      ? 'invalid'
      : !isOnline
        ? 'offline'
        : query.isError
          ? 'error'
          : waitingForDebounce ||
              query.isPending ||
              query.isFetching ||
              !previewData
            ? 'loading'
            : 'ready'

  const lanesPreview = status === 'error' ? null : displayPreview
  const originalCurrencyForLanes =
    lanesPreview?.originalCurrency ?? fallbackOriginalCurrency
  const pickerCurrencies = currencies.filter((currency) => {
    if (!currency.code) return false
    const destination = sharedExpenseCurrencyFromCode(currency.code)
    return (
      !isSameSharedExpenseCurrency(destination, fallbackOriginalCurrency) &&
      !knownDestinationKeys.has(sharedExpenseCurrencyKey(destination))
    )
  })
  const availablePickerCodes = new Set(
    pickerCurrencies.map((currency) => currency.code),
  )
  const pickerRecommendedCodes = friendMatch.recommendedCodes.filter((code) =>
    availablePickerCodes.has(code),
  )

  const queryErrorMessage = isProviderUnavailableFxError(query.error)
    ? t('fx.error.provider')
    : t('fx.error.generic')
  const stateError =
    status === 'error'
      ? queryErrorMessage
      : status === 'invalid'
        ? invalidOverride
          ? t('fx.manualRateInvalid')
          : !obligationsValid
            ? t('fx.invalidObligations')
            : t('fx.invalidInput')
        : status === 'offline'
          ? t('fx.offline')
          : null

  const outputDestinationKeys =
    status === 'ready' && previewData
      ? new Set(
          previewData.snapshots.map((snapshot) =>
            sharedExpenseCurrencyKey(snapshot.to),
          ),
        )
      : knownDestinationKeys
  const outputManualRates = parsedOverrides
    .filter(
      (entry) =>
        entry.valid &&
        entry.rate != null &&
        outputDestinationKeys.has(entry.key),
    )
    .map((entry) => ({ destination: entry.destination, rate: entry.rate! }))
    .toSorted((left, right) =>
      sharedExpenseCurrencyKey(left.destination).localeCompare(
        sharedExpenseCurrencyKey(right.destination),
      ),
    )
  const stateKey = jsonKey({
    manualRates: outputManualRates,
    valid: status === 'ready' || status === 'empty',
    status,
    preview: status === 'ready' ? previewData : null,
    error: stateError,
  })

  useEffect(() => {
    if (status !== 'ready' || !previewData) return
    const usedKeys = new Set(
      previewData.snapshots.map((snapshot) =>
        sharedExpenseCurrencyKey(snapshot.to),
      ),
    )
    // oxlint-disable-next-line react/set-state-in-effect -- prune manual rates for destinations not used by the settled preview.
    setOverrides((current) => {
      const entries = Object.entries(current)
      const kept = entries.filter(([key]) => usedKeys.has(key))
      if (kept.length === entries.length) return current
      return Object.fromEntries(kept)
    })
    setManualDestinations((current) => {
      const kept = current.filter((destination) =>
        usedKeys.has(sharedExpenseCurrencyKey(destination)),
      )
      return kept.length === current.length ? current : kept
    })
  }, [previewData, status])

  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])
  useEffect(() => {
    if (!stateKey) return
    onChangeRef.current?.(JSON.parse(stateKey) as SharedExpenseFxPreviewState)
  }, [stateKey])

  const handleAddManualDestination = (code: string) => {
    if (!code.trim()) return
    const destination = sharedExpenseCurrencyFromCode(code)
    const originalCurrency = sharedExpenseCurrencyFromCode(
      trimmedCurrencyCode || 'USD',
    )
    if (isSameSharedExpenseCurrency(destination, originalCurrency)) {
      return
    }
    setManualDestinations((current) =>
      current.some((candidate) =>
        isSameSharedExpenseCurrency(candidate, destination),
      )
        ? current
        : [...current, destination],
    )
  }
  const handleManualChange = useCallback(
    (destination: SharedExpenseFxCurrency, raw: string) => {
      const key = sharedExpenseCurrencyKey(destination)
      setOverrides((current) => {
        if (raw === '') {
          if (!(key in current)) return current
          const next = { ...current }
          delete next[key]
          return next
        }
        return { ...current, [key]: { destination, raw } }
      })
    },
    [],
  )
  const handleManualReset = useCallback((key: string) => {
    setOverrides((current) => {
      if (!(key in current)) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }, [])

  const displayGroups = (() => {
    if (!isOnline || !baseInputValid || obligationsEmpty) return []
    if (lanesPreview) {
      return buildDestinationGroups({
        legs: lanesPreview.legs,
        snapshots: lanesPreview.snapshots,
      })
    }
    if (
      (status === 'error' ||
        status === 'invalid' ||
        (status === 'loading' && parsedOverrides.length > 0)) &&
      knownDestinations.length > 0
    ) {
      return groupsFromDestinations(
        knownDestinations.filter(
          (destination) =>
            !isSameSharedExpenseCurrency(destination, originalCurrencyForLanes),
        ),
      )
    }
    return []
  })()

  let impactStatus: 'loading' | 'unavailable' | 'waiting' | 'ready' | null =
    null
  if (editBaseline && isOnline) {
    if (baselineQueryInput == null || baselineQuery.isError) {
      impactStatus = 'unavailable'
    } else if (
      baselineQuery.isPending ||
      baselineQuery.isFetching ||
      !baselineData
    ) {
      impactStatus = 'loading'
    } else if (status === 'ready' && previewData) {
      impactStatus = 'ready'
    } else {
      impactStatus = 'waiting'
    }
  }

  const identityOnlyReady =
    status === 'ready' &&
    previewData != null &&
    isIdentityOnlySharedExpenseFxPreview(previewData, participants)

  if (obligationsEmpty || (identityOnlyReady && !editBaseline)) return null

  const lanesToRender = identityOnlyReady ? [] : displayGroups
  const hasManualFallback = knownDestinations.some(
    (destination) =>
      !isSameSharedExpenseCurrency(destination, originalCurrencyForLanes),
  )

  return (
    <section
      className={cn('space-y-3 rounded-lg border bg-card px-4 py-4', className)}
      aria-labelledby={headingId}
      aria-busy={status === 'loading'}
      data-testid="shared-expense-fx-preview"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <h3
            id={headingId}
            className="text-xs font-medium tracking-wide text-muted-foreground uppercase"
          >
            {t('fx.title')}
          </h3>
          <p className="text-xs text-muted-foreground">{t('fx.description')}</p>
        </div>
        {status !== 'ready' &&
        status !== 'offline' &&
        status !== 'error' &&
        displayPreview ? (
          <Badge variant="outline">{t('fx.previousPreview')}</Badge>
        ) : null}
      </div>

      {status === 'invalid' && !invalidOverride ? (
        <p
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive"
        >
          {!obligationsValid
            ? t('fx.invalidObligations')
            : t('fx.invalidInput')}
        </p>
      ) : null}

      {status === 'offline' ? (
        <output className="block rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
          {t('fx.offline')}
        </output>
      ) : null}

      {status === 'loading' ? (
        <output className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          {displayPreview ? t('fx.loading') : t('fx.loadingInitial')}
        </output>
      ) : null}

      {status === 'error' ? (
        <>
          <Alert variant="destructive" className="px-3 py-2.5">
            <AlertTitle className="text-sm">{t('fx.error.title')}</AlertTitle>
            <AlertDescription className="space-y-2 text-xs">
              <p>{queryErrorMessage}</p>
              {!hasManualFallback && pickerCurrencies.length === 0 ? (
                <p>{t('fx.manualUnavailable')}</p>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 px-2.5 text-xs"
                onClick={() => void query.refetch()}
              >
                <RefreshCw className="me-1.5 h-3 w-3" aria-hidden="true" />
                {t('fx.error.retry')}
              </Button>
            </AlertDescription>
          </Alert>
          {pickerCurrencies.length > 0 ? (
            <div className="space-y-1.5 rounded-md border border-dashed px-3 py-2.5">
              <Label
                htmlFor={destinationPickerId}
                className="text-xs font-medium text-muted-foreground"
              >
                {t('fx.destinationPickerLabel')}
              </Label>
              <p
                id={destinationPickerHintId}
                className="text-xs text-muted-foreground"
              >
                {t('fx.destinationPickerHint')}
              </p>
              <div className="w-full sm:w-64">
                <CurrencySelector
                  id={destinationPickerId}
                  aria-label={t('fx.destinationPickerLabel')}
                  currencies={pickerCurrencies}
                  defaultValue=""
                  isLoading={false}
                  onValueChange={handleAddManualDestination}
                  recommendedCurrencyCodes={
                    pickerRecommendedCodes.length > 0
                      ? pickerRecommendedCodes
                      : undefined
                  }
                  placeholder={t('fx.destinationPickerPlaceholder')}
                />
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      {editBaseline && impactStatus ? (
        <FxEditImpactSection
          status={impactStatus}
          baseline={baselineData}
          current={status === 'ready' ? previewData : null}
          participants={participants}
        />
      ) : null}

      {lanesToRender.length > 0 ? (
        <div className="space-y-2" data-testid="shared-expense-fx-lanes">
          {lanesToRender.map((group) => {
            const destination = group.destination
            const entry = destination
              ? overrides[sharedExpenseCurrencyKey(destination)]
              : undefined
            const manualInvalid = entry
              ? !parseManualRate(entry.raw).valid
              : false
            return (
              <FxDestinationLane
                key={group.key}
                group={group}
                originalCurrency={originalCurrencyForLanes}
                participants={participants}
                currentParticipantId={currentParticipantId}
                mode="live"
                manualValue={entry?.raw ?? ''}
                manualInvalid={manualInvalid}
                onManualChange={
                  destination
                    ? (raw) => handleManualChange(destination, raw)
                    : undefined
                }
                onManualReset={() => handleManualReset(group.key)}
                manualDisabled={!isOnline}
              />
            )
          })}
        </div>
      ) : null}
    </section>
  )
}
