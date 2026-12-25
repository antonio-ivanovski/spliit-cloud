import { useMemo } from 'react'
import { useWatch, type UseFormReturn } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { useLocale } from '@/i18n/react'
import { cn, formatCurrency } from '@/lib/utils'
import {
  getExpenseObligations,
  type Currency,
  type ExpenseFormInputValues,
  type SuggestedSettlement,
} from '@spliit/domain'

import { buildSharedExpenseBalanceExpense } from './shared-expense-balance'

export type SharedDebtParticipant = { id: string; name: string }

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
}: {
  form: UseFormReturn<ExpenseFormInputValues>
  currency: Currency
  participants: SharedDebtParticipant[]
  /** Participants the server may allocate itemized remainder cents to. */
  participantIds?: string[]
  /** Canonical Expense id used to seed cent remainder allocation. */
  expenseId: string
  currentParticipantId?: string | null
}) {
  const amount = useWatch({ control: form.control, name: 'amount' })
  const splitMode = useWatch({ control: form.control, name: 'splitMode' })
  const paidBySplitMode = useWatch({
    control: form.control,
    name: 'paidBySplitMode',
  })
  const paidByList = useWatch({ control: form.control, name: 'paidByList' })
  const paidFor = useWatch({ control: form.control, name: 'paidFor' })
  const items = useWatch({ control: form.control, name: 'items' })
  const itemizedRemainder = useWatch({
    control: form.control,
    name: 'itemizedRemainder',
  })

  const obligations = useMemo(() => {
    const numericAmount = Number(amount) || 0
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) return []
    try {
      const balanceExpense = buildSharedExpenseBalanceExpense({
        values: {
          amount: numericAmount,
          splitMode: splitMode ?? 'EVENLY',
          paidBySplitMode: paidBySplitMode ?? 'BY_AMOUNT',
          paidByList: paidByList ?? [],
          paidFor: paidFor ?? [],
          items,
          itemizedRemainder,
        },
        currency,
        participantIds:
          participantIds ?? participants.map((participant) => participant.id),
        expenseId,
      })
      return getExpenseObligations(balanceExpense)
    } catch {
      return []
    }
  }, [
    amount,
    currency,
    expenseId,
    itemizedRemainder,
    items,
    paidByList,
    paidBySplitMode,
    paidFor,
    participantIds,
    participants,
    splitMode,
  ])

  return (
    <SharedExpenseDebtList
      obligations={obligations}
      participants={participants}
      currentParticipantId={currentParticipantId}
      currency={currency}
      className="mt-4 rounded-lg border bg-card px-4 py-4"
    />
  )
}
