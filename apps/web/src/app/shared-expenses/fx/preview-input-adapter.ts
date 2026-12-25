import { useMemo } from 'react'
import { useWatch, type UseFormReturn } from 'react-hook-form'

import {
  getBalancesByCurrency,
  getCurrency,
  getExpenseObligations,
  getSuggestedSettlements,
  parseTimeMinutes,
  wallTimeToUtc,
  type BalanceExpense,
  type ConversionSource,
  type Currency,
  type ExpenseFormInputValues,
  type SplitMode,
} from '@spliit/domain'

import { buildSharedExpenseBalanceExpense } from '../shared-expense-balance'
import {
  filterRemovedSharedExpenseFxObligations,
  sharedExpenseFxParticipantAccountId,
  type SharedExpenseFxCurrency,
  type SharedExpenseFxEditBaselineInput,
  type SharedExpenseFxObligation,
  type SharedExpenseFxParticipant,
} from './types'

export type SharedExpenseFxFormWatchValues = Pick<
  Partial<ExpenseFormInputValues>,
  | 'amount'
  | 'expenseDay'
  | 'expenseTime'
  | 'expenseTimeZone'
  | 'originalCurrency'
  | 'splitMode'
  | 'paidBySplitMode'
  | 'paidByList'
  | 'paidFor'
  | 'items'
  | 'itemizedRemainder'
>

/** Structural subset of a persisted expense needed for the edit baseline. */
export type SharedExpenseFxStoredExpense = {
  id: string
  amount: number
  expenseDate: Date | string
  splitMode: SplitMode
  paidBySplitMode: SplitMode
  originalAmount?: number | null
  originalCurrency?: string | null
  conversionRate?: number | null
  conversionSource?: ConversionSource | null
  paidByList: ReadonlyArray<{ ledgerParticipantId: string; shares: number }>
  paidFor: ReadonlyArray<{ ledgerParticipantId: string; shares: number }>
  items?: ReadonlyArray<{
    amount: number
    splitMode: SplitMode
    paidFor: ReadonlyArray<{
      ledgerParticipantId: string
      shares: number
    }>
  }> | null
  itemizedRemainder?: {
    splitMode: SplitMode
    paidFor: ReadonlyArray<{
      ledgerParticipantId: string
      shares: number
    }>
  } | null
}

export type SharedExpenseFxPreviewInput = {
  sharedExpenseId: string
  expenseDate: Date
  originalCurrencyCode: string
  obligations: SharedExpenseFxObligation[]
  participants: SharedExpenseFxParticipant[]
  currentParticipantId: string | null
  fallbackDestinations: readonly SharedExpenseFxCurrency[]
  editBaseline: SharedExpenseFxEditBaselineInput | null
}

export type SharedExpenseFxPreviewInputAdapterArgs = {
  sharedExpenseId: string
  /** Canonical Expense id used to seed itemized remainder cents. */
  expenseId?: string
  values: SharedExpenseFxFormWatchValues
  /** Ledger/group currency, also the expense currency in shared mode. */
  ledgerCurrency: Currency
  participants: readonly SharedExpenseFxParticipant[]
  /** Explicit itemized remainder IDs; defaults to assignable participants. */
  participantIds?: readonly string[]
  /** Existing persisted expense in edit mode; omit on create/copy. */
  baselineExpense?: SharedExpenseFxStoredExpense | null
  fallbackDestinations?: readonly SharedExpenseFxCurrency[]
  currentParticipantId?: string | null
}

function buildExpenseDate(values: SharedExpenseFxFormWatchValues): Date {
  if (!values.expenseDay || !values.expenseTime || !values.expenseTimeZone) {
    return new Date(Number.NaN)
  }
  try {
    return wallTimeToUtc(
      values.expenseDay,
      parseTimeMinutes(values.expenseTime),
      values.expenseTimeZone,
    )
  } catch {
    return new Date(Number.NaN)
  }
}

function storedExpenseToBalanceExpense(
  expense: SharedExpenseFxStoredExpense,
): BalanceExpense {
  return {
    id: expense.id,
    amount: expense.amount,
    splitMode: expense.splitMode,
    paidBySplitMode: expense.paidBySplitMode,
    originalAmount: expense.originalAmount ?? null,
    originalCurrency: expense.originalCurrency ?? null,
    conversionRate: expense.conversionRate ?? null,
    conversionSource: expense.conversionSource ?? null,
    paidByList: expense.paidByList.map((row) => ({
      participant: { id: row.ledgerParticipantId },
      shares: row.shares,
    })),
    paidFor: expense.paidFor.map((row) => ({
      participant: { id: row.ledgerParticipantId },
      shares: row.shares,
    })),
    items: (expense.items ?? []).map((item) => ({
      amount: item.amount,
      splitMode: item.splitMode,
      paidFor: item.paidFor.map((row) => ({
        participant: row.ledgerParticipantId,
        shares: row.shares,
      })),
    })),
    itemizedRemainder: expense.itemizedRemainder
      ? {
          splitMode: expense.itemizedRemainder.splitMode,
          paidFor: expense.itemizedRemainder.paidFor.map((row) => ({
            participant: row.ledgerParticipantId,
            shares: row.shares,
          })),
        }
      : null,
  }
}

function buildEditBaseline(args: {
  expense: SharedExpenseFxStoredExpense
  ledgerCurrency: Currency
  participants: readonly SharedExpenseFxParticipant[]
}): SharedExpenseFxEditBaselineInput {
  const storedOriginalCurrency = args.expense.originalCurrency?.trim() ?? ''
  const usesStoredOriginalCurrency = Boolean(
    storedOriginalCurrency && args.expense.conversionRate,
  )
  const ledgerCurrencyCode =
    args.ledgerCurrency.code || args.ledgerCurrency.symbol
  const originalCurrencyCode = usesStoredOriginalCurrency
    ? storedOriginalCurrency
    : ledgerCurrencyCode

  let obligations: SharedExpenseFxObligation[] = []
  try {
    const buckets = Object.values(
      getBalancesByCurrency(
        [storedExpenseToBalanceExpense(args.expense)],
        usesStoredOriginalCurrency ? storedOriginalCurrency : null,
      ),
    )
    obligations = buckets[0]
      ? getSuggestedSettlements(buckets[0]).map(({ from, to, amount }) => ({
          from,
          to,
          amount,
        }))
      : []
  } catch {
    obligations = []
  }

  return {
    expenseDate: new Date(args.expense.expenseDate),
    originalCurrencyCode,
    obligations: filterRemovedSharedExpenseFxObligations(
      obligations,
      args.participants,
    ),
  }
}

/**
 * Pure adapter from the shared-expense form's live watched values and the
 * previously saved expense into `SharedExpenseFxPreview` inputs. Keeps the form
 * wiring thin and independent from preview/debounce details.
 */
export function buildSharedExpenseFxPreviewInput(
  args: SharedExpenseFxPreviewInputAdapterArgs,
): SharedExpenseFxPreviewInput {
  const { values, ledgerCurrency, participants } = args
  const originalCurrencyCode =
    values.originalCurrency?.trim() ||
    ledgerCurrency.code ||
    ledgerCurrency.symbol
  const inputCurrency = values.originalCurrency?.trim()
    ? (getCurrency(values.originalCurrency.trim()) ?? ledgerCurrency)
    : ledgerCurrency
  const numericAmount = Number(values.amount) || 0

  let obligations: SharedExpenseFxObligation[] = []
  if (Number.isFinite(numericAmount) && numericAmount !== 0) {
    try {
      const participantIds: string[] = args.participantIds
        ? [...args.participantIds]
        : participants
            .filter(
              (participant) =>
                participant.removed !== true && participant.canAssign !== false,
            )
            .map((participant) => participant.id)
      const balanceExpense = buildSharedExpenseBalanceExpense({
        values: {
          amount: numericAmount,
          splitMode: values.splitMode ?? 'EVENLY',
          paidBySplitMode: values.paidBySplitMode ?? 'BY_AMOUNT',
          paidByList: values.paidByList ?? [],
          paidFor: values.paidFor ?? [],
          items: values.items,
          itemizedRemainder: values.itemizedRemainder,
        },
        currency: inputCurrency,
        participantIds,
        expenseId: args.expenseId ?? args.sharedExpenseId,
      })
      obligations = getExpenseObligations(balanceExpense)
        .filter(
          (obligation) =>
            Number.isSafeInteger(obligation.amount) && obligation.amount > 0,
        )
        .map(({ from, to, amount }) => ({ from, to, amount }))
    } catch {
      obligations = []
    }
  }

  return {
    sharedExpenseId: args.sharedExpenseId,
    expenseDate: buildExpenseDate(values),
    originalCurrencyCode,
    obligations: filterRemovedSharedExpenseFxObligations(
      obligations,
      participants,
    ),
    participants: participants.map((participant) => {
      const { id, name, pending, pendingFriendGroupId, removed, canAssign } =
        participant
      const accountId = sharedExpenseFxParticipantAccountId(participant)
      return {
        id,
        name,
        ...(pending !== undefined ? { pending } : {}),
        ...(accountId != null ? { accountId } : {}),
        ...(pendingFriendGroupId !== undefined ? { pendingFriendGroupId } : {}),
        ...(removed !== undefined ? { removed } : {}),
        ...(canAssign !== undefined ? { canAssign } : {}),
      }
    }),
    currentParticipantId: args.currentParticipantId ?? null,
    fallbackDestinations: args.fallbackDestinations ?? [],
    editBaseline: args.baselineExpense
      ? buildEditBaseline({
          expense: args.baselineExpense,
          ledgerCurrency,
          participants,
        })
      : null,
  }
}

/** React-hook-form adapter for the upcoming shared-expense form wiring. */
export function useSharedExpenseFxPreviewInput(
  args: Omit<SharedExpenseFxPreviewInputAdapterArgs, 'values'> & {
    form: UseFormReturn<ExpenseFormInputValues>
  },
): SharedExpenseFxPreviewInput {
  const {
    form,
    sharedExpenseId,
    expenseId,
    ledgerCurrency,
    participants,
    participantIds,
    baselineExpense,
    fallbackDestinations,
    currentParticipantId,
  } = args
  const amount = useWatch({ control: form.control, name: 'amount' })
  const expenseDay = useWatch({ control: form.control, name: 'expenseDay' })
  const expenseTime = useWatch({ control: form.control, name: 'expenseTime' })
  const expenseTimeZone = useWatch({
    control: form.control,
    name: 'expenseTimeZone',
  })
  const originalCurrency = useWatch({
    control: form.control,
    name: 'originalCurrency',
  })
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

  return useMemo(
    () =>
      buildSharedExpenseFxPreviewInput({
        sharedExpenseId,
        expenseId,
        ledgerCurrency,
        participants,
        participantIds,
        baselineExpense,
        fallbackDestinations,
        currentParticipantId,
        values: {
          amount,
          expenseDay,
          expenseTime,
          expenseTimeZone,
          originalCurrency,
          splitMode,
          paidBySplitMode,
          paidByList,
          paidFor,
          items,
          itemizedRemainder,
        },
      }),
    [
      amount,
      baselineExpense,
      currentParticipantId,
      expenseDay,
      expenseId,
      expenseTime,
      expenseTimeZone,
      fallbackDestinations,
      itemizedRemainder,
      items,
      ledgerCurrency,
      originalCurrency,
      paidByList,
      paidBySplitMode,
      paidFor,
      participantIds,
      participants,
      sharedExpenseId,
      splitMode,
    ],
  )
}
