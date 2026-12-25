import { useCallback, useState } from 'react'
import type { UseFormReturn } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { useLocale } from '@/i18n/react'
import { cn, formatCurrency } from '@/lib/utils'
import {
  getCurrency,
  type Currency,
  type ExpenseFormInputValues,
  type SuggestedSettlement,
} from '@spliit/domain'

import {
  SharedExpenseFxPreview,
  isIdentityOnlySharedExpenseFxPreview,
  useSharedExpenseFxPreviewInput,
  type SharedExpenseFxCurrency,
  type SharedExpenseFxParticipant,
  type SharedExpenseFxPreviewState,
  type SharedExpenseFxStoredExpense,
} from './fx'

export type SharedDebtParticipant = SharedExpenseFxParticipant

/**
 * Direct-debt rows for one shared expense, rendered from participant ids. Uses
 * "you" wording when the viewer's participant id is part of the leg.
 */
export function SharedExpenseDebtList({
  obligations,
  participants,
  currentParticipantId,
  currency,
  className,
}: {
  obligations: SuggestedSettlement[]
  participants: SharedDebtParticipant[]
  currentParticipantId?: string | null
  currency: Currency
  className?: string
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'SharedExpenses' })
  const locale = useLocale()
  if (obligations.length === 0) return null

  const nameFor = (participantId: string) =>
    participants.find((participant) => participant.id === participantId)
      ?.name ?? t('debts.unknownParticipant')

  return (
    <section
      className={cn('space-y-2', className)}
      aria-labelledby="shared-expense-debts-title"
      data-testid="shared-expense-debts"
    >
      <h3
        id="shared-expense-debts-title"
        className="text-xs font-medium tracking-wide text-muted-foreground uppercase"
      >
        {t('debts.title')}
      </h3>
      <ul className="space-y-1.5 text-sm">
        {obligations.map((leg, index) => {
          const amount = formatCurrency(currency, leg.amount, locale)
          let description: string
          if (
            currentParticipantId &&
            leg.to === currentParticipantId &&
            leg.from !== currentParticipantId
          ) {
            description = t('debts.owesYou', {
              name: nameFor(leg.from),
              amount,
            })
          } else if (
            currentParticipantId &&
            leg.from === currentParticipantId &&
            leg.to !== currentParticipantId
          ) {
            description = t('debts.youOwe', {
              name: nameFor(leg.to),
              amount,
            })
          } else {
            description = t('debts.owesOther', {
              from: nameFor(leg.from),
              to: nameFor(leg.to),
              amount,
            })
          }
          return (
            <li key={`${leg.from}-${leg.to}-${leg.amount}-${index}`}>
              {description}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** Live pre-save debt summary for the shared expense form. */
export function SharedExpenseDebtSummary({
  form,
  currency,
  participants,
  participantIds,
  expenseId,
  currentParticipantId,
  sharedExpenseId,
  baselineExpense,
  fallbackDestinations,
  onFxStateChange,
}: {
  form: UseFormReturn<ExpenseFormInputValues>
  currency: Currency
  participants: SharedDebtParticipant[]
  /** Participants the server may allocate itemized remainder cents to. */
  participantIds?: string[]
  /** Canonical Expense id used to seed cent remainder allocation. */
  expenseId: string
  currentParticipantId?: string | null
  /** Shared expense id enables the live converted-debt preview. */
  sharedExpenseId?: string
  /** Previously saved expense for the explicit edit impact comparison. */
  baselineExpense?: SharedExpenseFxStoredExpense | null
  /** Known destination currencies for provider-unavailable fallback. */
  fallbackDestinations?: readonly SharedExpenseFxCurrency[]
  onFxStateChange?: (state: SharedExpenseFxPreviewState) => void
}) {
  const fxInput = useSharedExpenseFxPreviewInput({
    form,
    sharedExpenseId: sharedExpenseId ?? '',
    expenseId,
    ledgerCurrency: currency,
    participants,
    ...(participantIds ? { participantIds } : {}),
    baselineExpense: baselineExpense ?? null,
    fallbackDestinations,
    currentParticipantId: currentParticipantId ?? null,
  })
  const [fxState, setFxState] = useState<SharedExpenseFxPreviewState | null>(
    null,
  )
  const handleFxStateChange = useCallback(
    (state: SharedExpenseFxPreviewState) => {
      setFxState(state)
      onFxStateChange?.(state)
    },
    [onFxStateChange],
  )
  const fxEnabled = Boolean(sharedExpenseId)
  const identityOnly =
    fxEnabled &&
    fxState?.status === 'ready' &&
    fxState.preview != null &&
    isIdentityOnlySharedExpenseFxPreview(fxState.preview, participants)
  const showDebtList = !fxEnabled || identityOnly
  // Obligations are computed in the form's input currency; only fall back to
  // the ledger currency when no known original currency is selected.
  const debtCurrency = getCurrency(fxInput.originalCurrencyCode) ?? currency

  return (
    <>
      {fxEnabled ? (
        <SharedExpenseFxPreview
          {...fxInput}
          onChange={handleFxStateChange}
          className="mt-4"
        />
      ) : null}
      {showDebtList ? (
        <SharedExpenseDebtList
          obligations={fxInput.obligations}
          participants={participants}
          currentParticipantId={currentParticipantId}
          currency={debtCurrency}
          className="mt-4 rounded-lg border bg-card px-4 py-4"
        />
      ) : null}
    </>
  )
}
