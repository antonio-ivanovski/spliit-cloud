import { createHash } from 'node:crypto'

import { TRPCError } from '@trpc/server'

import type { Prisma } from '@spliit/db'
import {
  expenseApiSchema,
  SHARED_EXPENSE_SELF_PARTICIPANT_KEY,
  sharedExpenseFriendParticipantKey,
  sharedExpenseRecurrenceTemplateSchema,
  type Expense,
  type SharedExpenseRecurrenceTemplate,
} from '@spliit/domain'

import {
  findActiveFriendGroupForPair,
  type SharedExpenseClient,
} from '../access'

/**
 * Everything needed to snapshot a saved shared expense into a recurrence
 * template.
 */
export const sharedExpenseRecurrenceSourceSelect = {
  id: true,
  createdByAccountId: true,
  recurringSeriesId: true,
  recurrenceSequence: true,
  ledger: { select: { currency: true, currencyCode: true } },
  expense: {
    select: {
      id: true,
      title: true,
      categoryId: true,
      amount: true,
      originalAmount: true,
      originalCurrency: true,
      conversionRate: true,
      conversionSource: true,
      paidBySplitMode: true,
      splitMode: true,
      notes: true,
      expenseDate: true,
      expenseTimeZone: true,
      paidByList: { select: { ledgerParticipantId: true, shares: true } },
      paidFor: { select: { ledgerParticipantId: true, shares: true } },
      items: {
        select: {
          title: true,
          unitPrice: true,
          quantity: true,
          amount: true,
          splitMode: true,
          paidFor: { select: { ledgerParticipantId: true, shares: true } },
        },
      },
      itemizedRemainder: {
        select: {
          splitMode: true,
          allocationMode: true,
          paidFor: { select: { ledgerParticipantId: true, shares: true } },
        },
      },
    },
  },
  participants: {
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      ledgerParticipantId: true,
      accountId: true,
      pendingFriendGroupId: true,
      removedAt: true,
      createdAt: true,
    },
  },
} satisfies Prisma.SharedExpenseSelect

export type SharedExpenseRecurrenceSource = Prisma.SharedExpenseGetPayload<{
  select: typeof sharedExpenseRecurrenceSourceSelect
}>

function preconditionFailed(message: string): TRPCError {
  return new TRPCError({ code: 'PRECONDITION_FAILED', message })
}

/**
 * Snapshot a saved shared expense into a recurrence template. Participant ids
 * are translated to stable keys because each materialized occurrence creates a
 * new ledger and new participant rows. Receipts/documents are excluded.
 */
export async function buildSharedExpenseRecurrenceTemplate(args: {
  client: SharedExpenseClient
  source: SharedExpenseRecurrenceSource
  creatorAccountId: string
}): Promise<SharedExpenseRecurrenceTemplate> {
  const expense = args.source.expense
  if (!expense) {
    throw preconditionFailed(
      'Save the shared expense before setting up a repeating schedule',
    )
  }
  if (args.source.createdByAccountId !== args.creatorAccountId) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Only the shared expense creator can set up repeating',
    })
  }

  const activeParticipants = args.source.participants.filter(
    (participant) => participant.removedAt === null,
  )
  const creatorParticipant = activeParticipants.find(
    (participant) => participant.accountId === args.creatorAccountId,
  )
  if (!creatorParticipant) {
    throw preconditionFailed(
      'The shared expense creator is not an active participant',
    )
  }

  const participantKeyByLedgerId = new Map<string, string>()
  participantKeyByLedgerId.set(
    creatorParticipant.ledgerParticipantId,
    SHARED_EXPENSE_SELF_PARTICIPANT_KEY,
  )
  const friendGroupIds: string[] = []

  for (const participant of activeParticipants) {
    if (
      participant.ledgerParticipantId === creatorParticipant.ledgerParticipantId
    ) {
      continue
    }
    let friendGroupId = participant.pendingFriendGroupId
    if (!friendGroupId && participant.accountId) {
      const group = await findActiveFriendGroupForPair(
        args.client,
        args.creatorAccountId,
        participant.accountId,
      )
      friendGroupId = group?.id ?? null
    }
    if (!friendGroupId) {
      throw preconditionFailed(
        'Recurring shared expenses require an active friend ledger for every participant',
      )
    }
    if (friendGroupIds.includes(friendGroupId)) {
      throw preconditionFailed(
        'Recurring shared expenses require distinct friend ledgers',
      )
    }
    friendGroupIds.push(friendGroupId)
    participantKeyByLedgerId.set(
      participant.ledgerParticipantId,
      sharedExpenseFriendParticipantKey(friendGroupId),
    )
  }

  if (friendGroupIds.length === 0) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'A shared expense needs at least one friend to repeat',
    })
  }

  const mapShares = (
    rows: Array<{ ledgerParticipantId: string; shares: number }>,
  ) =>
    rows.map((row) => {
      const participant = participantKeyByLedgerId.get(row.ledgerParticipantId)
      if (!participant) {
        throw preconditionFailed(
          'Cannot repeat a shared expense that references a removed participant',
        )
      }
      return { participant, shares: row.shares }
    })

  const conversionSource = expense.conversionSource ?? null
  const originalCurrency = expense.originalCurrency ?? null
  if (conversionSource) {
    if (!originalCurrency || expense.originalAmount === null) {
      throw preconditionFailed(
        'Shared expense conversion metadata is incomplete',
      )
    }
    if (conversionSource === 'CUSTOM' && !expense.conversionRate) {
      throw preconditionFailed(
        'Shared expense custom conversion rate is missing',
      )
    }
    if (conversionSource === 'EXACT' && expense.amount <= 0) {
      throw preconditionFailed(
        'Shared expense exact converted amount must be positive',
      )
    }
  }

  const itemizedRemainder = expense.itemizedRemainder
  const template = sharedExpenseRecurrenceTemplateSchema.parse({
    currency: {
      currency: args.source.ledger.currency,
      currencyCode: args.source.ledger.currencyCode ?? null,
    },
    friendGroupIds,
    title: expense.title,
    categoryId: expense.categoryId,
    amount: expense.originalAmount ?? expense.amount,
    conversionSource,
    originalCurrency,
    conversionRate:
      conversionSource === 'CUSTOM' ? expense.conversionRate : null,
    exactAmount: conversionSource === 'EXACT' ? expense.amount : null,
    isMultiPayer: expense.paidByList.length > 1,
    paidBySplitMode: expense.paidBySplitMode,
    paidByList: mapShares(expense.paidByList),
    paidFor: mapShares(expense.paidFor),
    splitMode: expense.splitMode,
    notes: expense.notes,
    items: expense.items.map((item) => ({
      title: item.title,
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      amount: item.amount,
      splitMode: item.splitMode,
      paidFor: mapShares(item.paidFor),
    })),
    itemizedRemainder: itemizedRemainder
      ? {
          splitMode: itemizedRemainder.splitMode,
          allocationMode: itemizedRemainder.allocationMode,
          paidFor: mapShares(itemizedRemainder.paidFor),
        }
      : null,
  })
  return template
}

function mapTemplateShares(
  rows: SharedExpenseRecurrenceTemplate['paidByList'],
  participantIdsByKey: ReadonlyMap<string, string>,
) {
  return rows.map((row) => {
    const participant = participantIdsByKey.get(row.participant)
    if (!participant) {
      throw new Error(
        `Shared expense recurrence is missing participant mapping for ${row.participant}`,
      )
    }
    return { participant, shares: row.shares }
  })
}

/**
 * Translate a template into the fresh occurrence's API expense payload. All
 * ledger participant ids are remapped, documents stay empty, and conversion
 * metadata keeps the entered amount/currency so the write resolves FX for the
 * occurrence date.
 */
export function buildSharedExpenseOccurrenceExpense(args: {
  template: SharedExpenseRecurrenceTemplate
  participantIdsByKey: ReadonlyMap<string, string>
  expenseDate: Date
  expenseTimeZone: string
}): Expense {
  const { template, participantIdsByKey } = args
  let conversion: Expense['conversion']
  if (template.conversionSource) {
    if (!template.originalCurrency) {
      throw new Error(
        'Shared expense recurrence conversion is missing currency',
      )
    }
    if (template.conversionSource === 'CUSTOM') {
      if (template.conversionRate == null) {
        throw new Error('Shared expense recurrence is missing custom rate')
      }
      conversion = {
        type: 'custom',
        currency: template.originalCurrency,
        rate: template.conversionRate,
      }
    } else if (template.conversionSource === 'EXACT') {
      if (template.exactAmount == null) {
        throw new Error('Shared expense recurrence is missing exact total')
      }
      conversion = {
        type: 'exact',
        currency: template.originalCurrency,
        amount: template.exactAmount,
      }
    } else {
      conversion = {
        type: 'exchange',
        currency: template.originalCurrency,
      }
    }
  }

  const expense = expenseApiSchema.parse({
    expenseDate: args.expenseDate,
    expenseTimeZone: args.expenseTimeZone,
    title: template.title,
    category: template.categoryId,
    amount: template.amount,
    ...(conversion ? { conversion } : {}),
    paidBySplitMode: template.paidBySplitMode,
    paidByList: mapTemplateShares(template.paidByList, participantIdsByKey),
    paidFor: mapTemplateShares(template.paidFor, participantIdsByKey),
    isMultiPayer: template.isMultiPayer,
    splitMode: template.splitMode,
    documents: [],
    ...(template.notes !== null ? { notes: template.notes } : {}),
    recurrence: null,
    recurrenceRule: 'NONE',
    items: template.items.map((item) => ({
      title: item.title,
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      amount: item.amount,
      splitMode: item.splitMode,
      paidFor: mapTemplateShares(item.paidFor, participantIdsByKey),
    })),
    ...(template.itemizedRemainder
      ? {
          itemizedRemainder: {
            splitMode: template.itemizedRemainder.splitMode,
            allocationMode: template.itemizedRemainder.allocationMode,
            paidFor: mapTemplateShares(
              template.itemizedRemainder.paidFor,
              participantIdsByKey,
            ),
          },
        }
      : {}),
  })
  return expense
}

export type DraftParticipantForMapping = {
  id: string
  accountId: string | null
  pending: boolean
}

/**
 * Map stable template participant keys to the freshly created draft's ledger
 * participant ids. `startSharedExpenseDraft` returns the creator followed by
 * the selected friend groups in the same order they were passed.
 */
export function mapDraftParticipantsToTemplateKeys(args: {
  creatorAccountId: string
  friendGroupIds: readonly string[]
  participants: readonly DraftParticipantForMapping[]
}): Map<string, string> {
  const creator = args.participants.find(
    (participant) =>
      participant.accountId === args.creatorAccountId && !participant.pending,
  )
  if (!creator) {
    throw new Error('Shared expense draft is missing its creator participant')
  }
  const friends = args.participants.filter(
    (participant) => participant.id !== creator.id,
  )
  if (friends.length !== args.friendGroupIds.length) {
    throw new Error('Shared expense draft participant count mismatch')
  }
  const idsByKey = new Map<string, string>([
    [SHARED_EXPENSE_SELF_PARTICIPANT_KEY, creator.id],
  ])
  args.friendGroupIds.forEach((friendGroupId, index) => {
    const participant = friends[index]
    if (!participant) {
      throw new Error('Shared expense draft participant order mismatch')
    }
    idsByKey.set(
      sharedExpenseFriendParticipantKey(friendGroupId),
      participant.id,
    )
  })
  return idsByKey
}

/**
 * UUID-shaped deterministic request id for occurrence draft/create steps.
 * Retrying the same occurrence (same series/sequence/date/template version)
 * replays the stored idempotency result instead of creating a second row.
 */
export function deterministicSharedExpenseRecurrenceRequestId(args: {
  seriesId: string
  sequence: number
  occurrenceDate: string
  templateVersion: number
  stage: 'draft' | 'create'
}): string {
  const hex = createHash('sha256')
    .update('spliit:shared-expense-recurrence:v1\0')
    .update(args.seriesId)
    .update('\0')
    .update(String(args.sequence))
    .update('\0')
    .update(args.occurrenceDate)
    .update('\0')
    .update(String(args.templateVersion))
    .update('\0')
    .update(args.stage)
    .digest('hex')
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-')
}
