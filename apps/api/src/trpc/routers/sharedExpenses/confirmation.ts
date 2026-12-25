import { createHash, randomUUID } from 'node:crypto'

import { TRPCError } from '@trpc/server'
import { EncryptJWT, jwtDecrypt } from 'jose'
import { z } from 'zod'

import {
  calculateExactShares,
  categoryIdSchema,
  computeExactSharesFromItems,
  computePaidForFromItems,
  DEFAULT_CATEGORY_ID,
  distributeRemainder,
  expenseApiSchema,
  getCategoryById,
  getCurrency,
  itemsExceedExpenseAmount,
  isValidDisplayShare,
  isValidMajorQuantity,
  lineAmountMinorFromMajor,
  quantityFromStored,
  quantityToStored,
  sharesAsFixedUnits,
  type Expense,
} from '@spliit/domain'

import type { getSharedExpenseDetails } from '../../../lib/api/shared-expenses'
import {
  previewSharedExpenseApproval,
  sharedExpenseApprovalFxSchema,
  sharedExpenseApprovalPlanSchema,
  type SharedExpenseApprovalPlan,
} from '../../../lib/api/shared-expenses/approval'
import {
  decimalToMinorUnits,
  localDateFromOffset,
} from '../../../lib/assistant/expense'
import { env } from '../../../lib/env'

type SharedExpenseDetails = Awaited<ReturnType<typeof getSharedExpenseDetails>>

const decimalString = z
  .string()
  .trim()
  .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/, 'Use a positive decimal string')

const signedDecimalString = z
  .string()
  .trim()
  .regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/, 'Use a signed decimal string')

const allocationSchema = z.object({
  participantId: z.string().min(1),
  amount: decimalString,
})

const splitSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('EVENLY'),
    participantIds: z.array(z.string().min(1)).min(1).optional(),
  }),
  z.object({
    mode: z.literal('BY_SHARES'),
    shares: z
      .array(
        z.object({
          participantId: z.string().min(1),
          shares: z.number().positive().refine(isValidDisplayShare, {
            message:
              'BY_SHARES value must be a positive decimal with at most two places (0.01–1,000,000)',
          }),
        }),
      )
      .min(1),
  }),
  z.object({
    mode: z.literal('BY_PERCENTAGE'),
    shares: z
      .array(
        z.object({
          participantId: z.string().min(1),
          percentage: decimalString,
        }),
      )
      .min(1),
  }),
  z.object({
    mode: z.literal('BY_AMOUNT'),
    shares: z.array(allocationSchema).min(1),
  }),
])

const itemSchema = z.object({
  title: z.string().trim().min(1).max(120),
  unitPrice: signedDecimalString,
  quantity: z
    .number()
    .refine((value) => isValidMajorQuantity(value))
    .default(1),
  split: splitSchema.optional(),
})

export const sharedExpensePrepareInputSchema = z
  .object({
    sharedExpenseId: z.string().min(1),
    amount: decimalString,
    title: z.string().trim().min(2).max(120),
    date: z.iso.date().optional(),
    category: categoryIdSchema.optional(),
    notes: z.string().max(10_000).optional(),
    paidBy: z.array(allocationSchema).min(1).optional(),
    split: splitSchema.optional(),
    items: z.array(itemSchema).min(1).max(100).optional(),
    remainderSplit: splitSchema.optional(),
    timezoneOffsetMinutes: z.number().int().min(-840).max(840).optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.items && input.split) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Use item splits instead of a flat split for itemized expenses',
        path: ['split'],
      })
    }
    if (!input.items && input.remainderSplit) {
      ctx.addIssue({
        code: 'custom',
        message: 'A remainder split requires itemized expense items',
        path: ['remainderSplit'],
      })
    }
  })

export type SharedExpensePrepareInput = z.infer<
  typeof sharedExpensePrepareInputSchema
>

const previewPersonSchema = z.object({
  participantId: z.string(),
  name: z.string(),
  shares: z.number().int(),
})

const previewSplitSchema = z.object({
  mode: z.enum([
    'EVENLY',
    'BY_SHARES',
    'BY_PERCENTAGE',
    'BY_AMOUNT',
    'ITEMIZED',
  ]),
  participants: z.array(previewPersonSchema),
})

export const sharedExpensePreviewSchema = z.object({
  operation: z.enum(['create', 'update']),
  sharedExpense: z.object({
    id: z.string(),
    ledgerId: z.string(),
    expenseId: z.string().nullable(),
    isDraft: z.boolean(),
    currency: z.string(),
    currencyCode: z.string().nullable(),
    decimalDigits: z.number().int().nonnegative(),
    version: z.number().int().positive().nullable(),
    participants: z.array(
      z.object({
        id: z.string(),
        accountId: z.string().nullable(),
        name: z.string(),
        image: z.string().nullable(),
        removed: z.boolean(),
        pending: z.boolean(),
      }),
    ),
  }),
  expenseCurrency: z.object({
    code: z.string().nullable(),
    symbol: z.string(),
    decimalDigits: z.number().int().nonnegative(),
  }),
  title: z.string(),
  amountMinor: z.number().int(),
  amount: z.string(),
  date: z.iso.date(),
  category: z.string(),
  notes: z.string().nullable(),
  paidBy: z.array(previewPersonSchema),
  split: previewSplitSchema,
  items: z.array(
    z.object({
      lineId: z.string(),
      title: z.string(),
      unitPriceMinor: z.number().int(),
      quantity: z.number().refine((value) => isValidMajorQuantity(value)),
      amountMinor: z.number().int(),
      split: previewSplitSchema,
    }),
  ),
  remainder: z
    .object({
      amountMinor: z.number().int(),
      split: previewSplitSchema,
    })
    .nullable(),
  conversion: z.null(),
  fx: sharedExpenseApprovalFxSchema,
  participantFingerprint: z.string().min(1),
  defaults: z.array(
    z.object({
      field: z.string(),
      label: z.string(),
      value: z.string(),
    }),
  ),
})

export type SharedExpensePreview = z.infer<typeof sharedExpensePreviewSchema>

export const sharedExpenseDeletePreviewSchema = z.object({
  operation: z.literal('delete'),
  sharedExpenseId: z.string(),
  expenseId: z.string().nullable(),
  isDraft: z.boolean(),
  title: z.string().nullable(),
  amount: z.string().nullable(),
  currency: z.string(),
  currencyCode: z.string().nullable(),
  date: z.iso.date().nullable(),
  participants: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      pending: z.boolean(),
    }),
  ),
})

export type SharedExpenseDeletePreview = z.infer<
  typeof sharedExpenseDeletePreviewSchema
>

export const sharedExpenseConfirmationTokenSchema = z.string().min(20)

export const sharedExpenseConfirmationTokenInputSchema = z.object({
  confirmationToken: sharedExpenseConfirmationTokenSchema,
})

type PreviewParticipant =
  SharedExpenseDetails['sharedExpense']['participants'][number]

function inputError(message: string): never {
  throw new TRPCError({ code: 'BAD_REQUEST', message })
}

function ensureUniqueParticipantIds(rows: Array<{ participant: string }>) {
  const ids = rows.map((row) => row.participant)
  if (new Set(ids).size !== ids.length) {
    inputError('A participant may only appear once in an allocation')
  }
}

type FlatSplitMode = Exclude<Expense['splitMode'], 'ITEMIZED'>
type NormalizedSplit = {
  splitMode: FlatSplitMode
  paidFor: Expense['paidFor']
}

function normalizeSplit(
  split: z.infer<typeof splitSchema>,
  amount: number,
  decimalDigits: number,
  participantIds: string[],
): NormalizedSplit {
  let normalized: NormalizedSplit
  if (split.mode === 'EVENLY') {
    normalized = {
      splitMode: 'EVENLY',
      paidFor: (split.participantIds ?? participantIds).map((participant) => ({
        participant,
        shares: 1,
      })),
    }
  } else if (split.mode === 'BY_SHARES') {
    normalized = {
      splitMode: 'BY_SHARES',
      paidFor: split.shares.map((row) => ({
        participant: row.participantId,
        shares: sharesAsFixedUnits(row.shares),
      })),
    }
  } else if (split.mode === 'BY_PERCENTAGE') {
    normalized = {
      splitMode: 'BY_PERCENTAGE',
      paidFor: split.shares.map((row) => ({
        participant: row.participantId,
        shares: decimalToMinorUnits(row.percentage, 2),
      })),
    }
  } else {
    normalized = {
      splitMode: 'BY_AMOUNT',
      paidFor: split.shares.map((row) => ({
        participant: row.participantId,
        shares: decimalToMinorUnits(row.amount, decimalDigits),
      })),
    }
  }
  ensureUniqueParticipantIds(normalized.paidFor)
  const allowed = new Set(participantIds)
  for (const row of normalized.paidFor) {
    if (!allowed.has(row.participant)) {
      inputError(`Unknown or stale participant ID: ${row.participant}`)
    }
  }
  if (
    normalized.splitMode === 'BY_AMOUNT' &&
    normalized.paidFor.reduce((sum, row) => sum + row.shares, 0) !== amount
  ) {
    inputError('Exact split amounts must total the target amount')
  }
  if (
    normalized.splitMode === 'BY_PERCENTAGE' &&
    normalized.paidFor.reduce((sum, row) => sum + row.shares, 0) !== 10_000
  ) {
    inputError('Percentage split values must total 100')
  }
  return normalized
}

function proportionalRemainder(
  items: NonNullable<Expense['items']>,
  participantIds: string[],
  itemsTotal: number,
  remainderAmount: number,
): NonNullable<Expense['itemizedRemainder']> {
  if (itemsTotal === 0) {
    const exact = calculateExactShares({
      amount: remainderAmount,
      splitMode: 'EVENLY',
      participants: participantIds.map((id) => ({ id, shares: 1 })),
    })
    const amounts = distributeRemainder(exact, remainderAmount, {
      strategy: 'PARTICIPANT_ID_DESC',
    })
    return {
      splitMode: 'BY_AMOUNT',
      allocationMode: 'CUSTOM',
      paidFor: Object.entries(amounts)
        .filter(([, shares]) => shares !== 0)
        .map(([participant, shares]) => ({ participant, shares })),
    }
  }
  const itemShares = computeExactSharesFromItems(
    items,
    participantIds,
    itemsTotal,
  )
  const proportional: Record<
    string,
    { numerator: bigint; denominator: bigint }
  > = {}
  for (const [participantId, share] of Object.entries(itemShares)) {
    proportional[participantId] = {
      numerator: share.numerator * BigInt(remainderAmount),
      denominator: share.denominator * BigInt(itemsTotal),
    }
  }
  const amounts = distributeRemainder(proportional, remainderAmount, {
    strategy: 'PARTICIPANT_ID_DESC',
  })
  return {
    splitMode: 'BY_AMOUNT',
    allocationMode: 'CUSTOM',
    paidFor: Object.entries(amounts)
      .filter(([, shares]) => shares !== 0)
      .map(([participant, shares]) => ({ participant, shares })),
  }
}

function storedParticipantIds(
  expense: NonNullable<SharedExpenseDetails['sharedExpense']['expense']>,
): string[] {
  const ids = new Set<string>()
  for (const row of expense.paidByList) ids.add(row.ledgerParticipantId)
  for (const row of expense.paidFor) ids.add(row.ledgerParticipantId)
  for (const item of expense.items ?? []) {
    for (const row of item.paidFor) ids.add(row.ledgerParticipantId)
  }
  for (const row of expense.itemizedRemainder?.paidFor ?? []) {
    ids.add(row.ledgerParticipantId)
  }
  return [...ids]
}

function participantPending(
  participant: PreviewParticipant & { pending?: boolean },
) {
  return participant.pending ?? participant.accountId === null
}

export async function buildSharedExpensePreview(args: {
  details: SharedExpenseDetails
  input: SharedExpensePrepareInput
  accountId: string
  now?: Date
}): Promise<{
  preview: SharedExpensePreview
  expense: Expense
  operation: 'create' | 'update'
  expenseId: string | null
  expectedVersion: number | null
  summary: string
  approval: SharedExpenseApprovalPlan
}> {
  const { details, input, accountId } = args
  const shared = details.sharedExpense
  const isDraft = shared.isDraft
  if (!isDraft && !shared.expense) {
    inputError('Shared expense has no expense to update')
  }
  const ledgerCurrencyCode = shared.currencyCode?.toUpperCase() ?? null
  const ledgerCurrency = ledgerCurrencyCode
    ? getCurrency(ledgerCurrencyCode)
    : null
  const decimalDigits = ledgerCurrency?.decimal_digits ?? 2
  const activeParticipants = shared.participants.filter(
    (participant) => !participant.removed,
  )
  const activeIds = activeParticipants.map((participant) => participant.id)
  const allowedIds = new Set(activeIds)
  if (shared.expense) {
    for (const id of storedParticipantIds(shared.expense)) allowedIds.add(id)
  }
  const allowedIdList = [...allowedIds]
  const assertParticipants = (ids: string[]) => {
    for (const id of ids) {
      if (!allowedIds.has(id)) {
        inputError(`Unknown or stale participant ID: ${id}`)
      }
    }
  }

  const amount = decimalToMinorUnits(input.amount, decimalDigits)
  if (amount <= 0) inputError('Amount must be greater than zero')

  const defaults: Array<{ field: string; label: string; value: string }> = []
  const addDefault = (field: string, label: string, value: string) => {
    if (!defaults.some((item) => item.field === field)) {
      defaults.push({ field, label, value })
    }
  }

  let paidByList: Expense['paidByList']
  if (input.paidBy) {
    paidByList = input.paidBy.map((row) => ({
      participant: row.participantId,
      shares: decimalToMinorUnits(row.amount, decimalDigits),
    }))
  } else {
    const callerParticipant = activeParticipants.find(
      (participant) => participant.accountId === accountId,
    )
    if (!callerParticipant) {
      inputError('Your shared expense participant is not available')
    }
    paidByList = [{ participant: callerParticipant.id, shares: amount }]
    addDefault('payer', 'Payer', 'You')
  }
  ensureUniqueParticipantIds(paidByList)
  assertParticipants(paidByList.map((row) => row.participant))

  let splitMode: Expense['splitMode']
  let paidFor: Expense['paidFor']
  let items: Expense['items']
  let itemizedRemainder: Expense['itemizedRemainder']
  let remainderAmount = 0
  if (input.items) {
    splitMode = 'ITEMIZED'
    items = input.items.map((item) => {
      const unitPrice = decimalToMinorUnits(item.unitPrice, decimalDigits, {
        allowNegative: true,
      })
      if (unitPrice === 0) {
        inputError(`Item unit price must not be zero: ${item.title}`)
      }
      const itemAmount = lineAmountMinorFromMajor(unitPrice, item.quantity)
      if (!Number.isSafeInteger(itemAmount)) {
        inputError(`Item amount is too large: ${item.title}`)
      }
      const normalized = (item.split
        ? normalizeSplit(item.split, itemAmount, decimalDigits, allowedIdList)
        : null) ?? {
        splitMode: 'EVENLY' as const,
        paidFor: activeIds.map((participant) => ({
          participant,
          shares: 1,
        })),
      }
      if (!item.split) {
        addDefault(
          'item-splits',
          'Item splits',
          'Evenly across current participants',
        )
      }
      return {
        title: item.title,
        unitPrice,
        quantity: quantityToStored(item.quantity),
        amount: itemAmount,
        splitMode: normalized.splitMode,
        paidFor: normalized.paidFor,
      }
    })
    const itemsTotal = items.reduce((sum, item) => sum + item.amount, 0)
    if (itemsExceedExpenseAmount(itemsTotal, amount)) {
      inputError('Item totals cannot exceed the expense total')
    }
    remainderAmount = amount - itemsTotal
    if (input.remainderSplit && remainderAmount === 0) {
      inputError('A remainder split was supplied, but there is no remainder')
    }
    if (remainderAmount !== 0) {
      if (input.remainderSplit) {
        const normalized = normalizeSplit(
          input.remainderSplit,
          remainderAmount,
          decimalDigits,
          allowedIdList,
        )
        itemizedRemainder = {
          splitMode: normalized.splitMode,
          allocationMode: 'CUSTOM',
          paidFor: normalized.paidFor,
        }
      } else {
        itemizedRemainder = proportionalRemainder(
          items,
          allowedIdList,
          itemsTotal,
          remainderAmount,
        )
        addDefault(
          'remainder',
          'Tax, tip and remainder',
          'Proportional to item subtotals',
        )
      }
    }
    paidFor = computePaidForFromItems(
      items,
      allowedIdList,
      amount,
      itemizedRemainder,
    ).paidFor
  } else if (input.split) {
    const normalized = normalizeSplit(
      input.split,
      amount,
      decimalDigits,
      allowedIdList,
    )
    splitMode = normalized.splitMode
    paidFor = normalized.paidFor
  } else {
    splitMode = 'EVENLY'
    paidFor = activeIds.map((participant) => ({
      participant,
      shares: 1,
    }))
    addDefault('split', 'Split', 'Evenly across current participants')
  }
  ensureUniqueParticipantIds(paidFor)
  assertParticipants(paidFor.map((row) => row.participant))

  const expenseDate = input.date
    ? new Date(`${input.date}T00:00:00.000Z`)
    : localDateFromOffset(args.now ?? new Date(), input.timezoneOffsetMinutes)
  const expense = expenseApiSchema.parse({
    expenseDate,
    expenseTimeZone: 'UTC',
    title: input.title,
    category: input.category ?? DEFAULT_CATEGORY_ID,
    amount,
    paidBySplitMode: 'BY_AMOUNT',
    paidByList,
    isMultiPayer: paidByList.length > 1,
    splitMode,
    paidFor,
    documents: [],
    notes: input.notes,
    recurrenceRule: 'NONE',
    recurrence: null,
    items,
    itemizedRemainder,
  })
  if (!input.date) addDefault('date', 'Date', 'Today')
  if (!input.category) addDefault('category', 'Category', 'General')

  const approval = await previewSharedExpenseApproval({
    accountId,
    sharedExpenseId: shared.id,
    shared,
    expense,
  })

  const nameById = new Map(
    shared.participants.map((participant) => [
      participant.id,
      participant.name,
    ]),
  )
  const preview: SharedExpensePreview = {
    operation: isDraft ? 'create' : 'update',
    sharedExpense: {
      id: shared.id,
      ledgerId: shared.ledgerId,
      expenseId: shared.expenseId,
      isDraft,
      currency: shared.currency,
      currencyCode: shared.currencyCode ?? null,
      decimalDigits,
      version: shared.expense?.version ?? null,
      participants: shared.participants.map((participant) => ({
        id: participant.id,
        accountId: participant.accountId,
        name: participant.name,
        image: participant.image,
        removed: participant.removed,
        pending: participantPending(participant),
      })),
    },
    expenseCurrency: {
      code: ledgerCurrencyCode,
      symbol: shared.currency,
      decimalDigits,
    },
    title: expense.title,
    amountMinor: expense.amount,
    amount: input.amount,
    date: input.date ?? utcDateIso(expense.expenseDate),
    category: getCategoryById(expense.category)?.name ?? 'General',
    notes: expense.notes ?? null,
    paidBy: expense.paidByList.map((row) => ({
      participantId: row.participant,
      name: nameById.get(row.participant) ?? 'Participant',
      shares: row.shares,
    })),
    split: {
      mode: expense.splitMode,
      participants: expense.paidFor.map((row) => ({
        participantId: row.participant,
        name: nameById.get(row.participant) ?? 'Participant',
        shares: row.shares,
      })),
    },
    items: (expense.items ?? []).map((item, index) => ({
      lineId: `item-${index + 1}`,
      title: item.title,
      unitPriceMinor: item.unitPrice,
      quantity: majorQuantity(item.quantity),
      amountMinor: item.amount,
      split: {
        mode: item.splitMode,
        participants: item.paidFor.map((row) => ({
          participantId: row.participant,
          name: nameById.get(row.participant) ?? 'Participant',
          shares: row.shares,
        })),
      },
    })),
    remainder:
      remainderAmount !== 0 && expense.itemizedRemainder
        ? {
            amountMinor: remainderAmount,
            split: {
              mode: expense.itemizedRemainder.splitMode,
              participants: expense.itemizedRemainder.paidFor.map((row) => ({
                participantId: row.participant,
                name: nameById.get(row.participant) ?? 'Participant',
                shares: row.shares,
              })),
            },
          }
        : null,
    conversion: null,
    fx: approval.fx,
    participantFingerprint: approval.participantFingerprint,
    defaults,
  }

  const operation = preview.operation
  const summary = summarizeSharedExpensePreview(preview)
  return {
    preview,
    expense,
    operation,
    expenseId: isDraft ? null : (shared.expenseId ?? null),
    expectedVersion: isDraft ? null : (shared.expense?.version ?? null),
    summary,
    approval,
  }
}

function utcDateIso(date: Date) {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function majorQuantity(storedQuantity: number) {
  return quantityFromStored(storedQuantity)
}

export function buildSharedExpenseDeletePreview(args: {
  details: SharedExpenseDetails
}): {
  preview: SharedExpenseDeletePreview
  summary: string
} {
  const shared = args.details.sharedExpense
  const ledgerCurrencyCode = shared.currencyCode?.toUpperCase() ?? null
  const currency = ledgerCurrencyCode ? getCurrency(ledgerCurrencyCode) : null
  const digits = currency?.decimal_digits ?? 2
  const preview: SharedExpenseDeletePreview = {
    operation: 'delete',
    sharedExpenseId: shared.id,
    expenseId: shared.expenseId,
    isDraft: shared.isDraft,
    title: shared.expense?.title ?? null,
    amount: shared.expense
      ? (shared.expense.amount / 10 ** digits).toFixed(digits)
      : null,
    currency: shared.currency,
    currencyCode: shared.currencyCode ?? null,
    date: shared.expense
      ? utcToWallDateIso(
          shared.expense.expenseDate,
          shared.expense.expenseTimeZone,
        )
      : null,
    participants: shared.participants.map((participant) => ({
      id: participant.id,
      name: participant.name,
      pending: participantPending(participant),
    })),
  }
  const names = preview.participants.map((participant) => participant.name)
  const summary = preview.isDraft
    ? `Delete draft shared expense with ${names.join(', ') || 'participants'}.`
    : `Delete shared expense ${JSON.stringify(preview.title ?? 'Untitled')} (${preview.amount ?? '0'} ${preview.currencyCode ?? preview.currency}) with ${names.join(', ') || 'participants'}.`
  return { preview, summary }
}

function utcToWallDateIso(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date)
    const value = Object.fromEntries(
      parts.map((part) => [part.type, part.value]),
    )
    return `${value.year}-${value.month}-${value.day}`
  } catch {
    return utcDateIso(date)
  }
}

function summaryText(value: string, maxLength = 120) {
  const normalized = value.replace(/[\p{Cc}\s]+/gu, ' ').trim()
  return normalized.length > maxLength
    ? `${normalized.slice(0, maxLength - 1).trimEnd()}…`
    : normalized
}

function formatApprovalMoney(
  amountMinor: number,
  currency: { currency: string; currencyCode: string | null },
): string {
  const code = currency.currencyCode
  const digits = code ? (getCurrency(code)?.decimal_digits ?? 2) : 2
  const value = amountMinor / 10 ** digits
  return `${value.toFixed(digits)} ${code ?? currency.currency}`
}

function summarizeConvertedObligations(preview: SharedExpensePreview): string {
  const nameById = new Map(
    preview.sharedExpense.participants.map((participant) => [
      participant.id,
      participant.name,
    ]),
  )
  const parts: string[] = []
  for (const leg of preview.fx.legs) {
    const destination = leg.destination
    if (!destination) continue
    const original = preview.fx.originalCurrency
    const identity =
      destination.currency === original.currency &&
      (destination.currencyCode ?? null) === (original.currencyCode ?? null)
    if (identity && !leg.snapshot) continue
    const fromName = nameById.get(leg.from) ?? leg.from
    const toName = nameById.get(leg.to) ?? leg.to
    const originalText = formatApprovalMoney(leg.amount, original)
    const convertedText = formatApprovalMoney(leg.convertedAmount, destination)
    let rateText = ''
    if (leg.snapshot) {
      const provenance = leg.snapshot.source === 'CUSTOM' ? 'manual' : 'market'
      rateText = ` at ${leg.snapshot.rate} ${provenance} rate (${leg.snapshot.lookupDate})`
    }
    parts.push(
      `${fromName} owes ${toName} ${originalText} -> ${convertedText}${rateText}`,
    )
  }
  return parts.length > 0 ? ` Converted debts: ${parts.join('; ')}.` : ''
}

export function summarizeSharedExpensePreview(
  preview: SharedExpensePreview,
): string {
  const currency =
    preview.expenseCurrency.code ?? preview.expenseCurrency.symbol
  const split = preview.split.participants
    .map((person) => `${summaryText(person.name, 80)}`)
    .join(', ')
  const payers = preview.paidBy
    .map((person) => `${summaryText(person.name, 80)}`)
    .join(', ')
  const action = preview.operation === 'update' ? 'Update' : 'Create'
  const summary = `${action} shared expense ${JSON.stringify(summaryText(preview.title))}: ${summaryText(preview.amount, 40)} ${currency} with ${split || 'participants'}, dated ${preview.date}, paid by ${payers || 'you'}, split ${preview.split.mode}.${summarizeConvertedObligations(preview)} Approval plan: ${preview.participantFingerprint}.`
  const warning = '… Details omitted. Review the full preview before approving.'
  return summary.length > 4096
    ? summary.slice(0, 4096 - warning.length) + warning
    : summary
}

const confirmationClaimsSchema = z.object({
  kind: z.enum(['create', 'update', 'delete']),
  accountId: z.string(),
  sharedExpenseId: z.string(),
  requestId: z.uuid(),
  expense: expenseApiSchema.nullable(),
  expenseId: z.string().nullable(),
  expectedVersion: z.number().int().positive().nullable(),
  summary: z.string().min(1).max(4096),
  approval: sharedExpenseApprovalPlanSchema.nullable().optional(),
})

export type SharedExpenseConfirmationClaims = z.infer<
  typeof confirmationClaimsSchema
>

function tokenKey() {
  const secret =
    env.ASSISTANT_CONFIRMATION_SECRET ??
    'spliit-assistant-development-secret-change-me'
  return createHash('sha256').update(secret).digest()
}

export async function sealSharedExpenseConfirmation(
  claims: Omit<SharedExpenseConfirmationClaims, 'requestId'> & {
    requestId?: string
  },
) {
  const requestId = claims.requestId ?? randomUUID()
  return new EncryptJWT({
    kind: claims.kind,
    accountId: claims.accountId,
    sharedExpenseId: claims.sharedExpenseId,
    requestId,
    expenseId: claims.expenseId,
    expectedVersion: claims.expectedVersion,
    summary: claims.summary,
    expense: claims.expense
      ? {
          ...claims.expense,
          expenseDate: claims.expense.expenseDate.toISOString(),
        }
      : null,
    approval: claims.approval ?? null,
  })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime('15m')
    .encrypt(tokenKey())
}

export async function openSharedExpenseConfirmation(token: string) {
  try {
    const { payload } = await jwtDecrypt(token, tokenKey(), {
      clockTolerance: 5,
    })
    return confirmationClaimsSchema.parse(payload)
  } catch {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'This preview expired or is invalid. Ask for a fresh preview.',
    })
  }
}

export async function openSharedExpenseConfirmationForAccount(
  token: string,
  accountId: string,
) {
  const claims = await openSharedExpenseConfirmation(token)
  if (claims.accountId !== accountId) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'This preview belongs to another account',
    })
  }
  return claims
}
