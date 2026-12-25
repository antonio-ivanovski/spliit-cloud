import { ChevronDown, Repeat2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { useOnlineStatus } from '@/lib/use-online-status'
import { cn } from '@/lib/utils'
import { trpc } from '@/trpc/client'

import {
  SharedExpenseRecurrence,
  type SharedExpenseRecurrenceProps,
  type SharedExpenseRecurrenceStatus,
} from '../recurrence/shared-expense-recurrence'

type Props = {
  sharedExpenseId: string
  /** False when the detail is rendered from an offline snapshot. */
  enabled?: boolean
  className?: string
}

/**
 * Lazy, collapsible recurrence management for shared-expense detail. The
 * recurrence query stays idle until the section is opened; creator-only
 * controls and read-only summaries are driven by the server's `canManage` flags
 * rather than inferred client-side. Controls are never rendered offline.
 */
export function SharedExpenseRecurrenceSection({
  sharedExpenseId,
  enabled = true,
  className,
}: Props) {
  const { t } = useTranslation(undefined, { keyPrefix: 'SharedExpenses' })
  const isOnline = useOnlineStatus()
  const [open, setOpen] = useState(false)
  const utils = trpc.useUtils()

  const query = trpc.sharedExpenses.recurrence.get.useQuery(
    { sharedExpenseId },
    {
      enabled: enabled && isOnline && open,
      retry: false,
      refetchOnWindowFocus: false,
      staleTime: 30_000,
    },
  )
  const setMutation = trpc.sharedExpenses.recurrence.set.useMutation()
  const pauseMutation = trpc.sharedExpenses.recurrence.pause.useMutation()
  const resumeMutation = trpc.sharedExpenses.recurrence.resume.useMutation()
  const cancelMutation = trpc.sharedExpenses.recurrence.cancel.useMutation()

  if (!enabled || !isOnline) return null

  const refreshAfterMutation = async (id: string) => {
    await Promise.all([
      utils.sharedExpenses.recurrence.get.invalidate({ sharedExpenseId: id }),
      utils.sharedExpenses.get.invalidate({ sharedExpenseId: id }),
      utils.sharedExpenses.list.invalidate(),
      utils.sharedExpenses.listForFriend.invalidate(),
    ])
  }

  const handleSetSchedule: SharedExpenseRecurrenceProps['onSetSchedule'] =
    async (input) => {
      const result = await setMutation.mutateAsync(input)
      await refreshAfterMutation(input.sharedExpenseId)
      return result
    }

  const handlePause: NonNullable<
    SharedExpenseRecurrenceProps['onPause']
  > = async (input) => {
    const result = await pauseMutation.mutateAsync(input)
    await refreshAfterMutation(input.sharedExpenseId)
    return result
  }

  const handleResume: NonNullable<
    SharedExpenseRecurrenceProps['onResume']
  > = async (input) => {
    const result = await resumeMutation.mutateAsync(input)
    await refreshAfterMutation(input.sharedExpenseId)
    return result
  }

  const handleCancel: NonNullable<
    SharedExpenseRecurrenceProps['onCancel']
  > = async (input) => {
    const result = await cancelMutation.mutateAsync(input)
    await refreshAfterMutation(input.sharedExpenseId)
    return result
  }

  const frequencyUnit = (
    frequency: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY',
  ): string => t(`recurrence.frequencyUnit.${frequency}`)

  const statusLabel = (status: SharedExpenseRecurrenceStatus): string =>
    t(`recurrence.status.${status}`)

  const recurrence = query.data?.recurrence ?? null
  const ruleSummary = recurrence
    ? t('recurrence.ruleSummary', {
        interval: recurrence.config.interval,
        frequency: frequencyUnit(recurrence.config.frequency),
      })
    : null
  const summary = query.isError
    ? t('recurrence.loadError')
    : query.data
      ? recurrence
        ? `${statusLabel(recurrence.status)} · ${ruleSummary ?? ''}`
        : t('recurrence.notScheduled')
      : open
        ? t('recurrence.loading')
        : t('recurrence.manageDescription')

  return (
    <section
      className={cn('border-t pt-4', className)}
      aria-label={t('recurrence.manageTitle')}
    >
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="group flex w-full cursor-pointer items-start gap-3 rounded-md px-1 py-1.5 text-start transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-hidden">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <Repeat2 className="h-4 w-4" aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-medium tracking-wide text-muted-foreground uppercase">
              {t('recurrence.manageTitle')}
            </span>
            <span
              className="mt-1 block text-sm text-foreground"
              data-testid="shared-expense-recurrence-summary"
            >
              {summary}
            </span>
          </span>
          <ChevronDown
            className="mt-1.5 h-4 w-4 shrink-0 -rotate-90 text-muted-foreground transition-transform duration-200 group-data-[panel-open]:rotate-0"
            aria-hidden="true"
          />
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-3">
          {!open ? null : query.isError ? (
            <div
              className="flex flex-col gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3"
              role="alert"
            >
              <p className="text-sm text-destructive">
                {t('recurrence.loadError')}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="self-start"
                onClick={() => void query.refetch()}
              >
                {t('new.retry')}
              </Button>
            </div>
          ) : !query.data ? (
            <p className="text-sm text-muted-foreground" aria-live="polite">
              {t('recurrence.loading')}
            </p>
          ) : (
            <SharedExpenseRecurrence
              sharedExpenseId={sharedExpenseId}
              recurrence={recurrence}
              canManage={query.data.canManage}
              onSetSchedule={handleSetSchedule}
              onPause={handlePause}
              onResume={handleResume}
              onCancel={handleCancel}
            />
          )}
        </CollapsibleContent>
      </Collapsible>
    </section>
  )
}
