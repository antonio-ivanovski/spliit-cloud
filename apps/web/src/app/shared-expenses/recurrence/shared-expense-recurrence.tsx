import { Pause, Pencil, Play, Repeat2, Trash } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import { useLocale } from '@/i18n/react'
import { useOnlineStatus } from '@/lib/use-online-status'
import { cn, formatZonedDate } from '@/lib/utils'
import type { RecurrenceConfig } from '@spliit/domain'

export type SharedExpenseRecurrenceStatus =
  | 'ACTIVE'
  | 'PAUSED'
  | 'COMPLETED'
  | 'CANCELLED'

export type SharedExpenseRecurrenceSeriesView = {
  id: string
  status: SharedExpenseRecurrenceStatus
  config: RecurrenceConfig
  timeZone: string
  anchorDate: Date | string
  nextOccurrenceDate: Date | string
  occurrencesCreated: number
  canManage: boolean
  canPause: boolean
  canResume: boolean
  canCancel: boolean
}

export type SharedExpenseRecurrenceProps = {
  sharedExpenseId: string
  recurrence: SharedExpenseRecurrenceSeriesView | null
  canManage: boolean
  onSetSchedule: (input: {
    sharedExpenseId: string
    recurrence: RecurrenceConfig
  }) => Promise<unknown>
  onPause?: (input: { sharedExpenseId: string }) => Promise<unknown>
  onResume?: (input: { sharedExpenseId: string }) => Promise<unknown>
  onCancel?: (input: { sharedExpenseId: string }) => Promise<unknown>
}

type Frequency = RecurrenceConfig['frequency']
type EndType = RecurrenceConfig['end']['type']
type PendingAction = 'set' | 'pause' | 'resume' | 'cancel' | null

const FREQUENCIES: readonly Frequency[] = [
  'DAILY',
  'WEEKLY',
  'MONTHLY',
  'YEARLY',
]

const END_TYPES: readonly EndType[] = ['INDEFINITE', 'COUNT', 'DATE']

function defaultEndDateInput(): string {
  const date = new Date()
  date.setUTCDate(date.getUTCDate() + 30)
  return date.toISOString().slice(0, 10)
}

function toDateOnlyInput(value: Date | string | undefined): string {
  if (!value) return ''
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toISOString().slice(0, 10)
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

// react-doctor-disable-next-line react-doctor/no-giant-component -- standalone recurrence manager owns form, status and creator controls
export function SharedExpenseRecurrence({
  sharedExpenseId,
  recurrence,
  canManage,
  onSetSchedule,
  onPause,
  onResume,
  onCancel,
}: SharedExpenseRecurrenceProps) {
  const { t } = useTranslation(undefined, { keyPrefix: 'SharedExpenses' })
  const { t: tOffline } = useTranslation()
  const locale = useLocale()
  const isOnline = useOnlineStatus()
  const { toast } = useToast()
  const idPrefix = useId()
  const [editingExisting, setEditingExisting] = useState(false)
  const [pending, setPending] = useState<PendingAction>(null)
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const [frequency, setFrequency] = useState<Frequency>(
    () => recurrence?.config.frequency ?? 'WEEKLY',
  )
  const [interval, setInterval] = useState(() =>
    String(recurrence?.config.interval ?? 1),
  )
  const [endType, setEndType] = useState<EndType>(
    () => recurrence?.config.end.type ?? 'INDEFINITE',
  )
  const [count, setCount] = useState(() =>
    recurrence?.config.end.type === 'COUNT'
      ? String(recurrence.config.end.count)
      : '5',
  )
  const [endDate, setEndDate] = useState(() =>
    recurrence?.config.end.type === 'DATE'
      ? toDateOnlyInput(recurrence.config.end.endDate)
      : defaultEndDateInput(),
  )
  const [formError, setFormError] = useState<string | null>(null)

  const busy = pending !== null
  const writesDisabled = busy || !isOnline
  const isTerminal =
    recurrence?.status === 'COMPLETED' || recurrence?.status === 'CANCELLED'
  const canShowControls = canManage && recurrence != null && !isTerminal
  const offlineNote = tOffline('OfflineReadOnly.reconnectToEdit')

  const loadFormFromRecurrence = () => {
    const config = recurrence?.config
    setFrequency(config?.frequency ?? 'WEEKLY')
    setInterval(String(config?.interval ?? 1))
    setEndType(config?.end.type ?? 'INDEFINITE')
    setCount(config?.end.type === 'COUNT' ? String(config.end.count) : '5')
    setEndDate(
      config?.end.type === 'DATE'
        ? toDateOnlyInput(config.end.endDate)
        : defaultEndDateInput(),
    )
    setFormError(null)
  }

  const frequencyLabel = (value: Frequency) =>
    t(`recurrence.frequencyOption.${value}`)

  const frequencyUnit = (value: Frequency) =>
    t(`recurrence.frequencyUnit.${value}`)

  const statusLabel = (status: SharedExpenseRecurrenceStatus) =>
    t(`recurrence.status.${status}`)

  const endTypeLabel = (value: EndType) => t(`recurrence.endOption.${value}`)

  const buildConfig = (): RecurrenceConfig | null => {
    const intervalValue = Number(interval)
    if (
      !/^\d+$/.test(interval.trim()) ||
      !Number.isInteger(intervalValue) ||
      intervalValue < 1 ||
      intervalValue > 99
    ) {
      setFormError(t('recurrence.intervalInvalid'))
      return null
    }
    if (endType === 'COUNT') {
      const countValue = Number(count)
      if (
        !/^\d+$/.test(count.trim()) ||
        !Number.isInteger(countValue) ||
        countValue < 1
      ) {
        setFormError(t('recurrence.countInvalid'))
        return null
      }
      return {
        frequency,
        interval: intervalValue,
        end: { type: 'COUNT', count: countValue },
      }
    }
    if (endType === 'DATE') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        setFormError(t('recurrence.endDateInvalid'))
        return null
      }
      const parsed = new Date(`${endDate}T00:00:00.000Z`)
      if (
        Number.isNaN(parsed.getTime()) ||
        parsed.toISOString().slice(0, 10) !== endDate
      ) {
        setFormError(t('recurrence.endDateInvalid'))
        return null
      }
      return {
        frequency,
        interval: intervalValue,
        end: { type: 'DATE', endDate: parsed },
      }
    }
    return {
      frequency,
      interval: intervalValue,
      end: { type: 'INDEFINITE' },
    }
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (writesDisabled) return
    setFormError(null)
    const config = buildConfig()
    if (!config) return
    setPending('set')
    try {
      await onSetSchedule({ sharedExpenseId, recurrence: config })
      setEditingExisting(false)
    } catch (error) {
      toast({
        description: errorMessage(error, t('recurrence.saveError')),
        variant: 'destructive',
      })
    } finally {
      setPending(null)
    }
  }

  const runControl = async (
    action: 'pause' | 'resume' | 'cancel',
    callback?: (input: { sharedExpenseId: string }) => Promise<unknown>,
  ) => {
    if (!callback || writesDisabled) return
    setPending(action)
    try {
      await callback({ sharedExpenseId })
      if (action === 'cancel') setConfirmingCancel(false)
    } catch (error) {
      toast({
        description: errorMessage(error, t('recurrence.actionError')),
        variant: 'destructive',
      })
    } finally {
      setPending(null)
    }
  }

  const showEditor =
    canManage && (recurrence == null || (editingExisting && !isTerminal))
  const nextOccurrenceDate = recurrence
    ? formatZonedDate(
        recurrence.nextOccurrenceDate instanceof Date
          ? recurrence.nextOccurrenceDate
          : new Date(recurrence.nextOccurrenceDate),
        locale,
        'UTC',
        { dateStyle: 'medium' },
      )
    : null

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Repeat2
            className="h-5 w-5 text-muted-foreground"
            aria-hidden="true"
          />
          {t('recurrence.title')}
        </CardTitle>
        <CardDescription>
          {recurrence
            ? t('recurrence.ruleSummary', {
                interval: recurrence.config.interval,
                frequency: frequencyUnit(recurrence.config.frequency),
              })
            : t('recurrence.description')}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {recurrence ? (
          <section className="flex flex-col gap-2" aria-live="polite">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={cn(
                  'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium',
                  recurrence.status === 'ACTIVE' &&
                    'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100',
                  recurrence.status === 'PAUSED' &&
                    'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100',
                  isTerminal &&
                    'border-muted-foreground/30 bg-muted text-muted-foreground',
                )}
              >
                {statusLabel(recurrence.status)}
              </span>
              <span className="text-sm text-muted-foreground tabular-nums">
                {t('recurrence.occurrenceCount', {
                  created: recurrence.occurrencesCreated,
                })}
              </span>
            </div>
            {recurrence.status === 'ACTIVE' ||
            recurrence.status === 'PAUSED' ? (
              <p className="text-sm text-muted-foreground">
                {t('recurrence.nextOccurrence', {
                  date: nextOccurrenceDate ?? '',
                })}
              </p>
            ) : recurrence.status === 'COMPLETED' ? (
              <p className="text-sm text-muted-foreground">
                {t('recurrence.completedDescription')}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t('recurrence.cancelledDescription')}
              </p>
            )}
          </section>
        ) : null}

        {!canManage ? (
          <p className="text-sm text-muted-foreground">
            {t('recurrence.creatorOnly')}
          </p>
        ) : null}

        {!isOnline ? (
          <output className="block rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
            {offlineNote}
          </output>
        ) : null}

        {showEditor ? (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => void handleSubmit(event)}
            noValidate
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${idPrefix}-interval`}>
                  {t('recurrence.intervalLabel')}
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    id={`${idPrefix}-interval`}
                    type="number"
                    min={1}
                    max={99}
                    inputMode="numeric"
                    value={interval}
                    disabled={writesDisabled}
                    aria-invalid={formError?.includes('interval') || undefined}
                    onChange={(event) => setInterval(event.target.value)}
                    className="w-24"
                  />
                  <select
                    aria-label={t('recurrence.frequencyLabel')}
                    className="h-11 w-full rounded-md border border-input bg-background px-3 text-base focus:ring-2 focus:ring-ring focus:outline-hidden sm:h-10 sm:text-sm"
                    value={frequency}
                    disabled={writesDisabled}
                    onChange={(event) =>
                      setFrequency(event.target.value as Frequency)
                    }
                  >
                    {FREQUENCIES.map((value) => (
                      <option key={value} value={value}>
                        {frequencyLabel(value)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${idPrefix}-end-type`}>
                  {t('recurrence.endLabel')}
                </Label>
                <select
                  id={`${idPrefix}-end-type`}
                  className="h-11 w-full rounded-md border border-input bg-background px-3 text-base focus:ring-2 focus:ring-ring focus:outline-hidden sm:h-10 sm:text-sm"
                  value={endType}
                  disabled={writesDisabled}
                  onChange={(event) => {
                    const next = event.target.value as EndType
                    setEndType(next)
                    if (
                      next === 'DATE' &&
                      !/^\d{4}-\d{2}-\d{2}$/.test(endDate)
                    ) {
                      setEndDate(defaultEndDateInput())
                    }
                  }}
                >
                  {END_TYPES.map((value) => (
                    <option key={value} value={value}>
                      {endTypeLabel(value)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {endType === 'COUNT' ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${idPrefix}-count`}>
                  {t('recurrence.countLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-count`}
                  type="number"
                  min={1}
                  inputMode="numeric"
                  value={count}
                  disabled={writesDisabled}
                  onChange={(event) => setCount(event.target.value)}
                  className="w-32"
                />
              </div>
            ) : null}

            {endType === 'DATE' ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${idPrefix}-end-date`}>
                  {t('recurrence.endDateLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-end-date`}
                  type="date"
                  value={endDate}
                  disabled={writesDisabled}
                  onChange={(event) => setEndDate(event.target.value)}
                  className="w-48"
                />
              </div>
            ) : null}

            {formError ? (
              <p className="text-sm text-destructive" role="alert">
                {formError}
              </p>
            ) : null}

            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={writesDisabled}>
                {pending === 'set'
                  ? t('recurrence.saving')
                  : recurrence
                    ? t('recurrence.saveSchedule')
                    : t('recurrence.startRepeating')}
              </Button>
              {recurrence ? (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={writesDisabled}
                  onClick={() => {
                    setEditingExisting(false)
                    setFormError(null)
                  }}
                >
                  {t('recurrence.cancelEdit')}
                </Button>
              ) : null}
            </div>
          </form>
        ) : null}

        {canShowControls && !editingExisting ? (
          <div className="flex flex-wrap gap-2">
            {recurrence?.status === 'ACTIVE' && recurrence.canPause ? (
              <Button
                type="button"
                variant="outline"
                disabled={writesDisabled || !onPause}
                onClick={() => void runControl('pause', onPause)}
              >
                <Pause className="me-2 h-4 w-4" aria-hidden="true" />
                {pending === 'pause'
                  ? t('recurrence.pausing')
                  : t('recurrence.pause')}
              </Button>
            ) : null}
            {recurrence?.status === 'PAUSED' && recurrence.canResume ? (
              <Button
                type="button"
                variant="outline"
                disabled={writesDisabled || !onResume}
                onClick={() => void runControl('resume', onResume)}
              >
                <Play className="me-2 h-4 w-4" aria-hidden="true" />
                {pending === 'resume'
                  ? t('recurrence.resuming')
                  : t('recurrence.resume')}
              </Button>
            ) : null}
            {!isTerminal ? (
              <Button
                type="button"
                variant="outline"
                disabled={writesDisabled}
                onClick={() => {
                  loadFormFromRecurrence()
                  setEditingExisting(true)
                }}
              >
                <Pencil className="me-2 h-4 w-4" aria-hidden="true" />
                {t('recurrence.editSchedule')}
              </Button>
            ) : null}
            {recurrence?.canCancel && onCancel && !confirmingCancel ? (
              <Button
                type="button"
                variant="outline"
                className="border-destructive text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={writesDisabled}
                onClick={() => setConfirmingCancel(true)}
              >
                <Trash className="me-2 h-4 w-4" aria-hidden="true" />
                {t('recurrence.cancelSchedule')}
              </Button>
            ) : null}
          </div>
        ) : null}

        {confirmingCancel && canShowControls ? (
          <section
            className="flex flex-col gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3"
            aria-label={t('recurrence.cancelConfirmTitle')}
          >
            <div className="flex flex-col gap-1">
              <p className="text-sm font-medium">
                {t('recurrence.cancelConfirmTitle')}
              </p>
              <p className="text-sm text-muted-foreground">
                {t('recurrence.cancelConfirmDescription')}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="destructive"
                disabled={writesDisabled}
                onClick={() => void runControl('cancel', onCancel)}
              >
                {pending === 'cancel'
                  ? t('recurrence.cancelling')
                  : t('recurrence.cancelConfirmAction')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => setConfirmingCancel(false)}
              >
                {t('recurrence.cancelConfirmKeep')}
              </Button>
            </div>
          </section>
        ) : null}
      </CardContent>
    </Card>
  )
}
