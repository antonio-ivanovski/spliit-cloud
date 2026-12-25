import { TRPCError } from '@trpc/server'

import { prisma, type Prisma } from '@spliit/db'
import {
  canonicalizeItemizedRemainder,
  computePaidForFromItems,
  conversionFromStored,
  dateOnlyInTimeZone,
  getCurrency,
  isSettlementCategory,
  toSecondPrecision,
  type Expense,
} from '@spliit/domain'
import type {
  ExpenseActivityChange,
  ExpenseChangedField,
} from '@spliit/domain/activities'

import {
  deleteS3Object,
  promoteUploadedDocumentDetailed,
} from '../../../routes/upload'
import {
  preservedExchangeFromStored,
  resolveConversion,
  type ConversionResolution,
} from '../../expense-conversion'
import { buildExpenseActivityData } from '../activities'
import { getApiBoss } from '../boss'
import {
  getExpenseChangeSummary,
  type ChangeContext,
} from '../expense-activity-diff'
import { promoteExpenseDocuments, resolveCategory } from '../expenses/helpers'
import { CREATE_OPERATIONS, runIdempotentCreate } from '../idempotency'
import {
  balanceExpenseSelect,
  type BalanceExpenseRow,
} from '../selects/balance-expense'
import { randomId } from '../shared'
import {
  bumpGroupOfflineRevisions,
  findActiveFriendGroupForPair,
  findFriendGroupIdsForPairs,
  loadSharedParticipantAccounts,
  lockSharedExpense,
  persistSharedExpenseFxSnapshots,
  prepareSharedExpenseFxForWrite,
  requireActiveSharedExpenseAccess,
  sharedExpenseParticipantSelect,
  sharedParticipantDisplay,
  type SharedExpenseFxWritePreparation,
  type SharedExpenseObligationParticipant,
} from './access'
import {
  recordSharedExpenseActivity,
  recordSharedExpenseDeletionActivity,
} from './activity'
import {
  validateSharedExpenseApprovalLive,
  type SharedExpenseApprovalPlan,
} from './approval'
import {
  getRequiredPairsForStoredExpense,
  reconcileSharedExpensePairLedgers,
} from './balances'
import type { SharedExpenseFxManualRate } from './fx'
import { assertSharedExpenseFxWriteConsistent } from './fx-write-guard'
import { handleSharedExpenseRecurrenceDeletion } from './recurrence/deletion'
import type { SharedExpenseRecurrencePublicationGuard } from './recurrence/guard'
import {
  resolveShareableFriendFromGroup,
  shareableFriendGroupSelect,
  type ShareableFriend,
} from './shareable-friends'

export class SharedExpenseVersionConflictError extends Error {
  constructor() {
    super('This expense changed while you were editing it')
    this.name = 'SharedExpenseVersionConflictError'
  }
}

type TransactionClient = Prisma.TransactionClient

type SharedExpenseWriteContext = {
  sharedExpense: {
    id: string
    ledgerId: string
    expenseId: string | null
    ledger: { id: string; currency: string; currencyCode: string | null }
  }
  participants: Awaited<ReturnType<typeof loadSharedParticipantAccounts>>
}

async function loadSharedExpenseFxSnapshots(
  client: Prisma.TransactionClient | typeof prisma,
  sharedExpenseId: string,
): Promise<unknown> {
  const row = await client.sharedExpense.findUnique({
    where: { id: sharedExpenseId },
    select: { fxSnapshots: true },
  })
  return row?.fxSnapshots ?? null
}

async function loadWriteContext(
  client: Prisma.TransactionClient | typeof prisma,
  sharedExpenseId: string,
  accountId: string,
): Promise<SharedExpenseWriteContext> {
  const access = await requireActiveSharedExpenseAccess({
    sharedExpenseId,
    accountId,
    client,
  })
  const participants = await loadSharedParticipantAccounts(
    client,
    sharedExpenseId,
  )
  return { sharedExpense: access.sharedExpense, participants }
}

function assertSharedExpenseSupported(
  expense: Expense,
  _ledger: { currencyCode: string | null },
): void {
  if (expense.amount === 0) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Shared expenses require a non-zero amount',
    })
  }
  if (isSettlementCategory(expense.category)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Settlement expenses cannot be shared',
    })
  }
  if (expense.recurrence != null || expense.recurrenceRule !== 'NONE') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Recurring expenses cannot be shared',
    })
  }
}

function rawExpenseParticipantIds(expense: Expense): string[] {
  return [
    ...expense.paidByList.map((row) => row.participant),
    ...expense.paidFor.map((row) => row.participant),
    ...(expense.items ?? []).flatMap((item) =>
      item.paidFor.map((row) => row.participant),
    ),
    ...(expense.itemizedRemainder?.paidFor ?? []).map((row) => row.participant),
  ]
}

function activeParticipantIds(
  participants: Array<{
    ledgerParticipantId: string
    accountId: string | null
    pendingFriendGroupId?: string | null
    removedAt: Date | null
  }>,
): Set<string> {
  const ids = new Set<string>()
  for (const participant of participants) {
    if (participant.removedAt != null) continue
    const isPending =
      participant.accountId == null &&
      (participant.pendingFriendGroupId ?? null) != null
    if (participant.accountId == null && !isPending) continue
    ids.add(participant.ledgerParticipantId)
  }
  return ids
}

function pendingFriendGroupIds(
  participants: Array<{
    pendingFriendGroupId?: string | null
    removedAt: Date | null
  }>,
): string[] {
  const ids = new Set<string>()
  for (const participant of participants) {
    if (participant.removedAt != null) continue
    if (participant.pendingFriendGroupId) {
      ids.add(participant.pendingFriendGroupId)
    }
  }
  return [...ids]
}

function storedExpenseParticipantIds(existing: {
  paidByList: Array<{ ledgerParticipantId: string }>
  paidFor: Array<{ ledgerParticipantId: string }>
  items: Array<{ paidFor: Array<{ ledgerParticipantId: string }> }>
  itemizedRemainder: {
    paidFor: Array<{ ledgerParticipantId: string }>
  } | null
}): Set<string> {
  const ids = new Set<string>()
  for (const row of existing.paidByList) ids.add(row.ledgerParticipantId)
  for (const row of existing.paidFor) ids.add(row.ledgerParticipantId)
  for (const item of existing.items) {
    for (const row of item.paidFor) ids.add(row.ledgerParticipantId)
  }
  for (const row of existing.itemizedRemainder?.paidFor ?? []) {
    ids.add(row.ledgerParticipantId)
  }
  return ids
}

function assertParticipantIdsAllowed(args: {
  expense: Expense
  activeIds: Set<string>
  existingIds: Set<string>
}): void {
  for (const id of rawExpenseParticipantIds(args.expense)) {
    if (!args.activeIds.has(id) && !args.existingIds.has(id)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Invalid participant ID: ${id}`,
      })
    }
  }
}

function collectActivityParticipantIds(args: {
  expense: Expense
  paidFor?: Array<{ participant: string }>
}): string[] {
  const ids = new Set<string>([
    ...rawExpenseParticipantIds(args.expense),
    ...(args.paidFor?.map((row) => row.participant) ?? []),
  ])
  return [...ids]
}

function canonicalItemizedAndPaidFor(args: {
  expense: Expense
  conversion: ConversionResolution
  memberIds: string[]
  expenseId: string
}): {
  itemizedRemainder: Expense['itemizedRemainder'] | null
  paidFor: Expense['paidFor']
} {
  const itemizedRemainder = args.expense.itemizedRemainder
    ? canonicalizeItemizedRemainder(args.expense.itemizedRemainder)
    : null
  const paidFor =
    args.expense.splitMode === 'ITEMIZED'
      ? computePaidForFromItems(
          args.expense.items ?? [],
          args.memberIds,
          args.conversion.originalAmount ?? args.conversion.ledgerAmountMinor,
          itemizedRemainder ?? undefined,
          args.expenseId,
        ).paidFor
      : args.expense.paidFor
  return { itemizedRemainder, paidFor }
}

function buildSharedExpenseFxInputRow(args: {
  id: string
  ledgerId: string
  expense: Expense
  conversion: ConversionResolution
  paidFor: Expense['paidFor']
  itemizedRemainder: Expense['itemizedRemainder'] | null
}): BalanceExpenseRow {
  const { expense, conversion } = args
  return {
    id: args.id,
    ledgerId: args.ledgerId,
    amount: conversion.ledgerAmountMinor,
    createdAt: new Date(),
    expenseDate: toSecondPrecision(new Date(expense.expenseDate)),
    expenseTimeZone: expense.expenseTimeZone,
    categoryId: expense.category,
    splitMode: expense.splitMode,
    paidBySplitMode: expense.paidBySplitMode,
    originalAmount: conversion.originalAmount,
    originalCurrency: conversion.originalCurrency,
    conversionRate: conversion.conversionRate,
    conversionSource: conversion.conversionSource,
    paidByList: expense.paidByList.map((row) => ({
      ledgerParticipantId: row.participant,
      shares: row.shares,
    })),
    paidFor: args.paidFor.map((row) => ({
      ledgerParticipantId: row.participant,
      shares: row.shares,
    })),
    items: (expense.items ?? []).map((item) => ({
      amount: item.amount,
      splitMode: item.splitMode,
      paidFor: item.paidFor.map((row) => ({
        ledgerParticipantId: row.participant,
        shares: row.shares,
      })),
    })),
    itemizedRemainder: args.itemizedRemainder
      ? {
          splitMode: args.itemizedRemainder.splitMode,
          allocationMode: args.itemizedRemainder.allocationMode ?? 'CUSTOM',
          paidFor: args.itemizedRemainder.paidFor.map((row) => ({
            ledgerParticipantId: row.participant,
            shares: row.shares,
          })),
        }
      : null,
  }
}

async function prepareSharedExpenseFx(args: {
  client: Prisma.TransactionClient | typeof prisma
  expense: BalanceExpenseRow
  participants: SharedExpenseObligationParticipant[]
  sharedLedger: { currency: string; currencyCode: string | null }
  existingFxSnapshots?: unknown
  manualRates?: readonly SharedExpenseFxManualRate[]
}) {
  return prepareSharedExpenseFxForWrite({
    client: args.client,
    expense: args.expense,
    participants: args.participants,
    sharedLedger: args.sharedLedger,
    existingFxSnapshots: args.existingFxSnapshots,
    manualRates: args.manualRates,
  })
}

async function createCanonicalSharedExpense(args: {
  tx: TransactionClient
  ledgerId: string
  expenseId: string
  expense: Expense
  conversion: Awaited<ReturnType<typeof resolveConversion>>
  documents: Awaited<ReturnType<typeof promoteExpenseDocuments>>
  actorAccountId: string
  itemizedPaidForMemberIds: string[]
}) {
  const {
    tx,
    ledgerId,
    expenseId,
    expense,
    conversion,
    documents,
    actorAccountId,
    itemizedPaidForMemberIds,
  } = args
  const expenseAmount = conversion.ledgerAmountMinor
  const expenseDate = toSecondPrecision(new Date(expense.expenseDate))
  const itemizedRemainder =
    expense.itemizedRemainder &&
    canonicalizeItemizedRemainder(expense.itemizedRemainder)
  const paidForRows =
    expense.splitMode === 'ITEMIZED'
      ? computePaidForFromItems(
          expense.items ?? [],
          itemizedPaidForMemberIds,
          conversion.originalAmount ?? expenseAmount,
          itemizedRemainder ?? undefined,
          expenseId,
        ).paidFor
      : expense.paidFor

  const created = await tx.expense.create({
    data: {
      id: expenseId,
      ledgerId,
      createdByAccountId: actorAccountId,
      expenseDate,
      expenseTimeZone: expense.expenseTimeZone,
      categoryId: expense.category,
      amount: expenseAmount,
      originalAmount: conversion.originalAmount,
      originalCurrency: conversion.originalCurrency,
      conversionRate: conversion.conversionRate,
      conversionSource: conversion.conversionSource,
      title: expense.title,
      paidBySplitMode: expense.paidBySplitMode,
      paidByList: {
        createMany: {
          data: expense.paidByList.map((paidBy) => ({
            ledgerParticipantId: paidBy.participant,
            shares: paidBy.shares,
          })),
        },
      },
      splitMode: expense.splitMode,
      paidFor: {
        createMany: {
          data: paidForRows.map((paidFor) => ({
            ledgerParticipantId: paidFor.participant,
            shares: paidFor.shares,
          })),
        },
      },
      items: {
        create: (expense.items ?? []).map((item) => ({
          id: randomId(),
          title: item.title,
          unitPrice: item.unitPrice,
          quantity: item.quantity,
          amount: item.amount,
          splitMode: item.splitMode,
          paidFor: {
            createMany: {
              data: item.paidFor.map((paidFor) => ({
                ledgerParticipantId: paidFor.participant,
                shares: paidFor.shares,
              })),
            },
          },
        })),
      },
      ...(itemizedRemainder
        ? {
            itemizedRemainder: {
              create: {
                splitMode: itemizedRemainder.splitMode,
                allocationMode: itemizedRemainder.allocationMode ?? 'CUSTOM',
                paidFor: {
                  createMany: {
                    data: itemizedRemainder.paidFor.map((paidFor) => ({
                      ledgerParticipantId: paidFor.participant,
                      shares: paidFor.shares,
                    })),
                  },
                },
              },
            },
          }
        : {}),
      documents: {
        createMany: {
          data: documents.map((doc) => ({
            id: randomId(),
            url: doc.url,
            fileName: doc.fileName ?? null,
            contentType: doc.contentType ?? null,
            width: doc.width ?? null,
            height: doc.height ?? null,
            ledgerId,
          })),
        },
      },
      notes: expense.notes,
    },
  })

  return { created, expenseAmount, expenseDate, paidForRows }
}

async function recordSharedExpenseWriteActivity(args: {
  tx: TransactionClient
  sharedExpenseId: string
  ledgerId: string
  ledgerCurrencyCode: string | null
  type: 'EXPENSE_CREATED' | 'EXPENSE_UPDATED'
  expenseId: string
  expense: Expense
  expenseAmount: number
  conversion: Awaited<ReturnType<typeof resolveConversion>>
  actionAccountId: string
  affectedParticipants: string[]
  changedFields?: ExpenseChangedField[]
  changes?: ExpenseActivityChange[]
  boss: Awaited<ReturnType<typeof getApiBoss>>
}) {
  const {
    tx,
    sharedExpenseId,
    ledgerId,
    ledgerCurrencyCode,
    type,
    expenseId,
    expense,
    expenseAmount,
    conversion,
    actionAccountId,
    affectedParticipants,
    changedFields,
    changes,
    boss,
  } = args
  const expenseDate = toSecondPrecision(new Date(expense.expenseDate))
  const dateStr = dateOnlyInTimeZone(expenseDate, expense.expenseTimeZone)
    .toISOString()
    .slice(0, 10)
  await recordSharedExpenseActivity({
    tx,
    sharedExpenseId,
    ledgerId,
    type,
    actorAccountId: actionAccountId,
    expenseId,
    data: buildExpenseActivityData({
      summary: expense.title,
      title: expense.title,
      amount: expenseAmount,
      currencyCode: conversion.originalCurrency ?? null,
      date: dateStr,
      ...(changedFields !== undefined ? { changedFields } : {}),
      ...(changes !== undefined ? { changes } : {}),
      affectedParticipants,
      originalAmount: conversion.originalAmount ?? undefined,
      conversionRate: conversion.conversionRate ?? undefined,
      conversionSource: conversion.conversionSource,
      ledgerCurrencyCode,
    }),
    boss,
  })
}

export async function startSharedExpenseDraft(args: {
  requestId: string
  friendAccountIds?: string[]
  friendGroupIds?: string[]
  currencyCode?: string | null
  accountId: string
}) {
  const friendAccountIds = args.friendAccountIds ?? []
  const friendGroupIds = args.friendGroupIds ?? []
  if (friendAccountIds.length === 0 && friendGroupIds.length === 0) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Select at least one friend',
    })
  }
  if (new Set(friendAccountIds).size !== friendAccountIds.length) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Duplicate friend accounts are not allowed',
    })
  }
  if (new Set(friendGroupIds).size !== friendGroupIds.length) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Duplicate friend groups are not allowed',
    })
  }
  if (friendAccountIds.includes(args.accountId)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'You cannot share an expense with yourself',
    })
  }
  const requestedCurrency = args.currencyCode?.trim() || null
  let requestedCurrencyCode: string | null = null
  let requestedCurrencySymbol: string | null = null
  if (requestedCurrency) {
    const normalizedCode = requestedCurrency.toUpperCase()
    const catalogCurrency = getCurrency(normalizedCode)
    if (!catalogCurrency) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Unsupported currency code: ${requestedCurrency}`,
      })
    }
    requestedCurrencyCode = catalogCurrency.code
    requestedCurrencySymbol = catalogCurrency.symbol
  }

  const { value } = await runIdempotentCreate({
    accountId: args.accountId,
    operation: CREATE_OPERATIONS.sharedExpenseDraft,
    requestId: args.requestId,
    input: {
      friendAccountIds,
      friendGroupIds,
      currencyCode: requestedCurrencyCode,
    },
    execute: async (tx) => {
      const caller = await tx.user.findUnique({
        where: { id: args.accountId },
        select: { id: true, name: true, image: true },
      })
      if (!caller) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        })
      }

      const selected: ShareableFriend[] = []
      const now = new Date()

      if (friendGroupIds.length > 0) {
        const groups = await tx.group.findMany({
          where: { id: { in: friendGroupIds } },
          select: shareableFriendGroupSelect,
        })
        const groupsById = new Map(groups.map((group) => [group.id, group]))
        for (const groupId of friendGroupIds) {
          const group = groupsById.get(groupId)
          if (!group) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'One or more selected friends could not be found',
            })
          }
          const friend = resolveShareableFriendFromGroup(
            group,
            args.accountId,
            now,
          )
          if (!friend) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message:
                'Selected friends must have an active friend ledger or a pending invitation',
            })
          }
          selected.push(friend)
        }
      }

      if (friendAccountIds.length > 0) {
        const users = await tx.user.findMany({
          where: { id: { in: friendAccountIds } },
          select: { id: true, name: true, image: true },
        })
        const usersById = new Map(users.map((user) => [user.id, user]))
        for (const friendId of friendAccountIds) {
          const user = usersById.get(friendId)
          if (!user) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'One or more selected friends could not be found',
            })
          }
          const group = await findActiveFriendGroupForPair(
            tx,
            args.accountId,
            friendId,
          )
          if (!group?.ledger) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message:
                'Selected friends must already have an active friend ledger with you',
            })
          }
          selected.push({
            friendGroupId: group.id,
            accountId: friendId,
            name: user.name,
            pickerName: user.name,
            image: user.image ?? null,
            currency: group.ledger.currency,
            currencyCode: group.ledger.currencyCode ?? null,
            pending: false,
          })
        }
      }

      if (selected.length === 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Select at least one friend',
        })
      }
      if (
        new Set(selected.map((friend) => friend.friendGroupId)).size !==
        selected.length
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Duplicate friend selections are not allowed',
        })
      }

      // Mixed-currency selections are allowed. An explicit currencyCode locks
      // the shared ledger to that original expense currency even when none of
      // the selected friends uses it; without one, use the first selected
      // ledger's currency.
      let currency = selected[0]!.currency
      let currencyCode = selected[0]!.currencyCode ?? null
      if (requestedCurrencyCode && requestedCurrencySymbol) {
        currency = requestedCurrencySymbol
        currencyCode = requestedCurrencyCode
      }

      const ledgerId = randomId()
      const sharedExpenseId = randomId()
      await tx.ledger.create({
        data: { id: ledgerId, currency, currencyCode },
      })
      await tx.sharedExpense.create({
        data: {
          id: sharedExpenseId,
          ledgerId,
          createdByAccountId: args.accountId,
        },
      })

      const participantEntries: Array<{
        accountId: string | null
        name: string
        image: string | null
        pending: boolean
        pendingFriendGroupId: string | null
      }> = [
        {
          accountId: args.accountId,
          name: caller.name,
          image: caller.image ?? null,
          pending: false,
          pendingFriendGroupId: null,
        },
        ...selected.map((friend) => ({
          accountId: friend.accountId,
          name: friend.name,
          image: friend.image,
          pending: friend.pending,
          pendingFriendGroupId: friend.pending ? friend.friendGroupId : null,
        })),
      ]

      const participants: Array<{
        id: string
        accountId: string | null
        name: string
        image: string | null
        pending: boolean
        pendingFriendGroupId: string | null
      }> = []
      for (const entry of participantEntries) {
        const ledgerParticipantId = randomId()
        await tx.ledgerParticipant.create({
          data: {
            id: ledgerParticipantId,
            ledgerId,
            kind: 'ACCOUNT_MEMBER',
            ...(entry.pending ? { displayName: entry.name } : {}),
          },
        })
        await tx.sharedExpenseParticipant.create({
          data: {
            id: randomId(),
            sharedExpenseId,
            ledgerParticipantId,
            accountId: entry.accountId,
            pendingFriendGroupId: entry.pendingFriendGroupId,
          },
        })
        participants.push({
          id: ledgerParticipantId,
          accountId: entry.accountId,
          name: entry.name,
          image: entry.image,
          pending: entry.pending,
          pendingFriendGroupId: entry.pendingFriendGroupId,
        })
      }

      return {
        id: sharedExpenseId,
        ledgerId,
        currency,
        currencyCode,
        participants,
      }
    },
  })
  return value
}

export async function createSharedExpense(args: {
  sharedExpenseId: string
  requestId: string
  expense: Expense
  accountId: string
  recurrenceGuard?: SharedExpenseRecurrencePublicationGuard
  manualRates?: readonly SharedExpenseFxManualRate[]
  approval?: SharedExpenseApprovalPlan
}) {
  const { value } = await runIdempotentCreate({
    accountId: args.accountId,
    operation: CREATE_OPERATIONS.sharedExpense,
    requestId: args.requestId,
    input: {
      sharedExpenseId: args.sharedExpenseId,
      expense: args.expense,
      manualRates: args.manualRates ?? null,
    },
    prepare: async () => {
      const context = await loadWriteContext(
        prisma,
        args.sharedExpenseId,
        args.accountId,
      )
      if (context.sharedExpense.expenseId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Shared expense already has an expense',
        })
      }
      assertSharedExpenseSupported(args.expense, context.sharedExpense.ledger)
      const ids = activeParticipantIds(context.participants)
      assertParticipantIdsAllowed({
        expense: args.expense,
        activeIds: ids,
        existingIds: new Set(),
      })
      const expenseDate = toSecondPrecision(new Date(args.expense.expenseDate))
      const [conversion, documents, notificationBoss] = await Promise.all([
        resolveConversion(args.expense, {
          ledgerCurrency: context.sharedExpense.ledger.currencyCode,
          expenseDate,
        }),
        promoteExpenseDocuments(args.expense.documents),
        getApiBoss(),
      ])
      let fx: SharedExpenseFxWritePreparation | null = null
      if (!args.approval) {
        const canonical = canonicalItemizedAndPaidFor({
          expense: args.expense,
          conversion,
          memberIds: [...ids],
          expenseId: args.sharedExpenseId,
        })
        fx = await prepareSharedExpenseFx({
          client: prisma,
          expense: buildSharedExpenseFxInputRow({
            id: args.sharedExpenseId,
            ledgerId: context.sharedExpense.ledgerId,
            expense: args.expense,
            conversion,
            paidFor: canonical.paidFor,
            itemizedRemainder: canonical.itemizedRemainder ?? null,
          }),
          participants: context.participants,
          sharedLedger: context.sharedExpense.ledger,
          existingFxSnapshots: null,
          manualRates: args.manualRates,
        })
      }
      return { conversion, documents, notificationBoss, fx }
    },
    execute: async (tx, prepared) => {
      await lockSharedExpense(tx, args.sharedExpenseId)
      const context = await loadWriteContext(
        tx,
        args.sharedExpenseId,
        args.accountId,
      )
      if (context.sharedExpense.expenseId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Shared expense already has an expense',
        })
      }
      assertSharedExpenseSupported(args.expense, context.sharedExpense.ledger)
      const ids = activeParticipantIds(context.participants)
      assertParticipantIdsAllowed({
        expense: args.expense,
        activeIds: ids,
        existingIds: new Set(),
      })
      const approvalSnapshots = args.approval
        ? (
            await validateSharedExpenseApprovalLive({
              client: tx,
              sharedExpense: {
                id: context.sharedExpense.id,
                ledgerId: context.sharedExpense.ledgerId,
                currency: context.sharedExpense.ledger.currency,
                currencyCode: context.sharedExpense.ledger.currencyCode,
              },
              participants: context.participants,
              expected: args.approval,
              expense: args.expense,
              existingFxSnapshots: await loadSharedExpenseFxSnapshots(
                tx,
                args.sharedExpenseId,
              ),
            })
          ).storedSnapshots
        : null
      const storedFxSnapshots =
        approvalSnapshots ?? prepared.fx?.storedSnapshots
      if (!storedFxSnapshots) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Shared expense FX snapshots are missing',
        })
      }

      // Canonical id parity: the client uses the shared expense id as the
      // domain remainder seed for its live debt preview, so the persisted
      // canonical Expense must carry the same id.
      const expenseId = args.sharedExpenseId
      const { created, expenseAmount, paidForRows } =
        await createCanonicalSharedExpense({
          tx,
          ledgerId: context.sharedExpense.ledgerId,
          expenseId,
          expense: args.expense,
          conversion: prepared.conversion,
          documents: prepared.documents,
          actorAccountId: args.accountId,
          itemizedPaidForMemberIds: [...ids],
        })

      await tx.sharedExpense.update({
        where: { id: args.sharedExpenseId },
        data: { expenseId, updatedAt: new Date() },
      })
      await persistSharedExpenseFxSnapshots({
        tx,
        sharedExpenseId: args.sharedExpenseId,
        snapshots: storedFxSnapshots,
      })

      await recordSharedExpenseWriteActivity({
        tx,
        sharedExpenseId: args.sharedExpenseId,
        ledgerId: context.sharedExpense.ledgerId,
        ledgerCurrencyCode: context.sharedExpense.ledger.currencyCode,
        type: 'EXPENSE_CREATED',
        expenseId,
        expense: args.expense,
        expenseAmount,
        conversion: prepared.conversion,
        actionAccountId: args.accountId,
        affectedParticipants: collectActivityParticipantIds({
          expense: args.expense,
          paidFor: paidForRows,
        }),
        boss: prepared.notificationBoss,
      })

      const stored = await tx.expense.findUnique({
        where: { id: expenseId },
        select: balanceExpenseSelect,
      })
      if (!stored) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Shared expense was not persisted',
        })
      }
      const pairs = getRequiredPairsForStoredExpense({
        id: args.sharedExpenseId,
        expense: stored,
        participants: context.participants,
      })
      await reconcileSharedExpensePairLedgers({
        tx,
        sharedExpenseId: args.sharedExpenseId,
        currency: context.sharedExpense.ledger.currency,
        currencyCode: context.sharedExpense.ledger.currencyCode,
        oldPairGroups: [],
        pairs,
        allowMixedCurrency: true,
        pendingGroupIds: [
          ...new Set([
            ...pendingFriendGroupIds(context.participants),
            ...(prepared.fx?.pendingPairs.map(
              (pair) => pair.pendingFriendGroupId,
            ) ?? []),
          ]),
        ],
      })

      await assertSharedExpenseFxWriteConsistent({
        tx,
        sharedExpenseId: args.sharedExpenseId,
      })
      await args.recurrenceGuard?.({
        tx,
        sharedExpenseId: args.sharedExpenseId,
        expenseId,
        accountId: args.accountId,
      })
      return { expenseId, version: created.version }
    },
  })
  return value
}

type ExistingSharedExpenseRow = Prisma.ExpenseGetPayload<{
  include: {
    paidByList: true
    paidFor: true
    documents: true
    items: { include: { paidFor: true } }
    itemizedRemainder: { include: { paidFor: true } }
  }
}>

async function loadExistingSharedExpenseRow(
  client: Prisma.TransactionClient | typeof prisma,
  sharedExpenseId: string,
  ledgerId: string,
): Promise<ExistingSharedExpenseRow | null> {
  const shared = await client.sharedExpense.findUnique({
    where: { id: sharedExpenseId },
    select: { expenseId: true },
  })
  if (!shared?.expenseId) return null
  return client.expense.findFirst({
    where: { id: shared.expenseId, ledgerId },
    include: {
      paidByList: true,
      paidFor: true,
      documents: true,
      items: { include: { paidFor: true } },
      itemizedRemainder: { include: { paidFor: true } },
    },
  })
}

type SharedExpenseDiffExpense = Parameters<typeof getExpenseChangeSummary>[0]

function existingSharedExpenseDiffShape(
  existing: ExistingSharedExpenseRow,
): SharedExpenseDiffExpense {
  return {
    title: existing.title,
    amount: existing.amount,
    expenseDate: existing.expenseDate,
    expenseTimeZone: existing.expenseTimeZone,
    category: existing.categoryId as Expense['category'],
    notes: existing.notes ?? undefined,
    recurrenceRule: 'NONE',
    recurrence: null,
    splitMode: existing.splitMode,
    paidBySplitMode: existing.paidBySplitMode,
    paidByList: existing.paidByList.map((row) => ({
      participant: row.ledgerParticipantId,
      shares: row.shares,
    })),
    paidFor: existing.paidFor.map((row) => ({
      participant: row.ledgerParticipantId,
      shares: row.shares,
    })),
    items: existing.items.map((item) => ({
      id: item.id,
      title: item.title,
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      amount: item.amount,
      splitMode: item.splitMode,
      paidFor: item.paidFor.map((row) => ({
        participant: row.ledgerParticipantId,
        shares: row.shares,
      })),
    })),
    itemizedRemainder: existing.itemizedRemainder
      ? {
          splitMode: existing.itemizedRemainder.splitMode,
          allocationMode: existing.itemizedRemainder.allocationMode,
          paidFor: existing.itemizedRemainder.paidFor.map((row) => ({
            participant: row.ledgerParticipantId,
            shares: row.shares,
          })),
        }
      : undefined,
    documents: existing.documents.map((doc) => ({
      id: doc.id,
      url: doc.url,
      fileName: doc.fileName,
      contentType: doc.contentType,
      width: doc.width,
      height: doc.height,
    })),
    conversion: conversionFromStored({
      conversionSource: existing.conversionSource,
      originalCurrency: existing.originalCurrency,
      conversionRate: existing.conversionRate,
      amount: existing.amount,
    }),
    originalAmount: existing.originalAmount ?? undefined,
    originalCurrency: existing.originalCurrency ?? undefined,
    conversionRate: existing.conversionRate ?? undefined,
    conversionSource: existing.conversionSource,
  } as SharedExpenseDiffExpense
}

function resolvedSharedExpenseDiffShape(
  expense: Expense,
  conversion: ConversionResolution,
): SharedExpenseDiffExpense {
  return {
    ...expense,
    amount: conversion.ledgerAmountMinor,
    conversion: conversion.conversionSource
      ? conversion.conversionSource === 'CUSTOM'
        ? ({
            type: 'custom' as const,
            currency: conversion.originalCurrency ?? '',
            rate: conversion.conversionRate ?? 1,
          } as const)
        : conversion.conversionSource === 'EXACT'
          ? ({
              type: 'exact' as const,
              currency: conversion.originalCurrency ?? '',
              amount: conversion.ledgerAmountMinor,
            } as const)
          : ({
              type: 'exchange' as const,
              currency: conversion.originalCurrency ?? '',
            } as const)
      : undefined,
    originalAmount: conversion.originalAmount ?? undefined,
    originalCurrency: conversion.originalCurrency ?? undefined,
    conversionRate: conversion.conversionRate ?? undefined,
    conversionSource: conversion.conversionSource,
  }
}

function sharedExpenseChangeContext(args: {
  ledger: { currency: string; currencyCode: string | null }
  participants: Awaited<ReturnType<typeof loadSharedParticipantAccounts>>
}): ChangeContext {
  const participantNameMap = new Map<string, string>()
  for (const participant of args.participants) {
    participantNameMap.set(
      participant.ledgerParticipantId,
      sharedParticipantDisplay(participant).name,
    )
  }
  return {
    getParticipantName: (id) => participantNameMap.get(id) ?? id,
    getCategoryName: (id) => resolveCategory(id).name,
    formatCurrencyCents: (cents, currency) => {
      const code = currency ?? args.ledger.currencyCode ?? args.ledger.currency
      const currencyDef = code ? getCurrency(code) : undefined
      const digits = currencyDef?.decimal_digits ?? 2
      const sign = cents < 0 ? '-' : ''
      const abs = Math.abs(cents)
      const scale = 10 ** digits
      const whole = Math.floor(abs / scale)
      if (digits === 0) return `${sign}${code} ${whole}`
      const frac = abs % scale
      return `${sign}${code} ${whole}.${frac.toString().padStart(digits, '0')}`
    },
    ledgerCurrencyCode: args.ledger.currencyCode ?? args.ledger.currency,
  }
}

type ExistingIncomingDocumentRow = {
  id: string
  ledgerId: string
  expenseId: string | null
  url: string
}

async function loadIncomingDocumentsInLedger(args: {
  client: Prisma.TransactionClient | typeof prisma
  ledgerId: string
  documents: Expense['documents']
}): Promise<Map<string, ExistingIncomingDocumentRow>> {
  const ids = [...new Set(args.documents.map((doc) => doc.id))]
  if (ids.length === 0) return new Map()
  const existing = await args.client.expenseDocument.findMany({
    where: { id: { in: ids } },
    select: { id: true, ledgerId: true, expenseId: true, url: true },
  })
  const existingById = new Map<string, ExistingIncomingDocumentRow>()
  for (const doc of existing) {
    if (doc.ledgerId !== args.ledgerId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Document does not belong to this shared expense ledger',
      })
    }
    existingById.set(doc.id, doc)
  }
  return existingById
}

async function deleteS3ObjectsBestEffort(
  urls: Iterable<string>,
  warningPrefix: string,
): Promise<void> {
  for (const url of new Set(urls)) {
    try {
      await deleteS3Object(url)
    } catch (err) {
      console.warn(warningPrefix, err)
    }
  }
}

export type PromotedSharedExpenseUpdateDocuments = {
  documents: Expense['documents']
  createdPermanentUrls: string[]
  temporarySourceUrls: string[]
}

/**
 * Promote uploaded update documents while retaining their staged `tmp/` sources
 * until the database transaction commits. This keeps retry possible after a
 * rollback (e.g. version conflict): rollback deletes only newly created
 * permanent copies, while success deletes the staged sources afterward.
 */
export async function promoteSharedExpenseUpdateDocuments(
  documents: Expense['documents'],
): Promise<PromotedSharedExpenseUpdateDocuments> {
  const settled = await Promise.allSettled(
    documents.map(async (doc) => {
      const promoted = await promoteUploadedDocumentDetailed(doc.url, {
        deleteSource: false,
      })
      return {
        ...doc,
        url: promoted.url,
        created: promoted.created,
        temporarySourceUrl: promoted.sourceKey != null ? doc.url : null,
      }
    }),
  )
  const promotedDocuments: Expense['documents'] = []
  const createdPermanentUrls: string[] = []
  const temporarySourceUrls: string[] = []
  let firstFailure: unknown = null
  let failed = false
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') {
      const { created, temporarySourceUrl, ...doc } = outcome.value
      if (created) createdPermanentUrls.push(outcome.value.url)
      if (temporarySourceUrl) temporarySourceUrls.push(temporarySourceUrl)
      promotedDocuments.push(doc)
    } else if (!failed) {
      failed = true
      firstFailure = outcome.reason
    }
  }
  if (failed) {
    // Clean up only permanent copies this attempt created; leave staged tmp
    // sources intact so the prompt/batch can be retried.
    await deleteS3ObjectsBestEffort(
      createdPermanentUrls,
      '[shared-expenses] failed to delete promoted document after promotion failure:',
    )
    throw firstFailure
  }
  return {
    documents: promotedDocuments,
    createdPermanentUrls: [...new Set(createdPermanentUrls)],
    temporarySourceUrls: [...new Set(temporarySourceUrls)],
  }
}

export async function updateSharedExpense(args: {
  sharedExpenseId: string
  expenseId: string
  expectedVersion: number
  expense: Expense
  accountId: string
  manualRates?: readonly SharedExpenseFxManualRate[]
  approval?: SharedExpenseApprovalPlan
}) {
  const preAccess = await requireActiveSharedExpenseAccess({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
  })
  if (!preAccess.sharedExpense.expenseId) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Shared expense has no expense to update',
    })
  }
  if (preAccess.sharedExpense.expenseId !== args.expenseId) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Expense not found' })
  }
  const preParticipants = await loadSharedParticipantAccounts(
    prisma,
    args.sharedExpenseId,
  )
  assertSharedExpenseSupported(args.expense, preAccess.sharedExpense.ledger)
  const preExisting = await loadExistingSharedExpenseRow(
    prisma,
    args.sharedExpenseId,
    preAccess.sharedExpense.ledgerId,
  )
  if (!preExisting) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Expense not found' })
  }
  const preActiveIds = activeParticipantIds(preParticipants)
  const preExistingIds = storedExpenseParticipantIds(preExisting)
  assertParticipantIdsAllowed({
    expense: args.expense,
    activeIds: preActiveIds,
    existingIds: preExistingIds,
  })
  const preAllAllowedIds = new Set([...preActiveIds, ...preExistingIds])

  await loadIncomingDocumentsInLedger({
    client: prisma,
    ledgerId: preAccess.sharedExpense.ledgerId,
    documents: args.expense.documents,
  })
  const expenseDate = toSecondPrecision(new Date(args.expense.expenseDate))
  const preservedExchange =
    preExisting.conversionSource === 'EXCHANGE'
      ? preservedExchangeFromStored(
          preExisting,
          preAccess.sharedExpense.ledger.currencyCode,
        )
      : undefined
  const [conversion, notificationBoss] = await Promise.all([
    resolveConversion(
      args.expense,
      {
        ledgerCurrency: preAccess.sharedExpense.ledger.currencyCode,
        expenseDate,
      },
      preservedExchange ? { preserveExchange: preservedExchange } : undefined,
    ),
    getApiBoss(),
  ])
  let fx: SharedExpenseFxWritePreparation | null = null
  if (!args.approval) {
    const preFxSnapshots = await loadSharedExpenseFxSnapshots(
      prisma,
      args.sharedExpenseId,
    )
    const preCanonical = canonicalItemizedAndPaidFor({
      expense: args.expense,
      conversion,
      memberIds: [...preAllAllowedIds],
      expenseId: args.expenseId,
    })
    fx = await prepareSharedExpenseFx({
      client: prisma,
      expense: buildSharedExpenseFxInputRow({
        id: args.expenseId,
        ledgerId: preAccess.sharedExpense.ledgerId,
        expense: args.expense,
        conversion,
        paidFor: preCanonical.paidFor,
        itemizedRemainder: preCanonical.itemizedRemainder ?? null,
      }),
      participants: preParticipants,
      sharedLedger: preAccess.sharedExpense.ledger,
      existingFxSnapshots: preFxSnapshots,
      manualRates: args.manualRates,
    })
  }
  const promoted = await promoteSharedExpenseUpdateDocuments(
    args.expense.documents,
  )
  const documents = promoted.documents

  const obsoleteDocumentUrls: string[] = []

  let result
  try {
    result = await prisma.$transaction(async (tx) => {
      await lockSharedExpense(tx, args.sharedExpenseId)
      const context = await loadWriteContext(
        tx,
        args.sharedExpenseId,
        args.accountId,
      )
      if (!context.sharedExpense.expenseId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Shared expense has no expense to update',
        })
      }
      if (context.sharedExpense.expenseId !== args.expenseId) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Expense not found' })
      }
      assertSharedExpenseSupported(args.expense, context.sharedExpense.ledger)
      const existingDocumentRows = await loadIncomingDocumentsInLedger({
        client: tx,
        ledgerId: context.sharedExpense.ledgerId,
        documents,
      })
      const existing = await loadExistingSharedExpenseRow(
        tx,
        args.sharedExpenseId,
        context.sharedExpense.ledgerId,
      )
      if (!existing) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Expense not found' })
      }
      const activeIds = activeParticipantIds(context.participants)
      const existingIds = storedExpenseParticipantIds(existing)
      assertParticipantIdsAllowed({
        expense: args.expense,
        activeIds,
        existingIds,
      })
      const approvalSnapshots = args.approval
        ? (
            await validateSharedExpenseApprovalLive({
              client: tx,
              sharedExpense: {
                id: context.sharedExpense.id,
                ledgerId: context.sharedExpense.ledgerId,
                currency: context.sharedExpense.ledger.currency,
                currencyCode: context.sharedExpense.ledger.currencyCode,
              },
              participants: context.participants,
              expected: args.approval,
              expense: args.expense,
              existingFxSnapshots: await loadSharedExpenseFxSnapshots(
                tx,
                args.sharedExpenseId,
              ),
            })
          ).storedSnapshots
        : null
      const storedFxSnapshots = approvalSnapshots ?? fx?.storedSnapshots
      if (!storedFxSnapshots) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Shared expense FX snapshots are missing',
        })
      }
      const allAllowedIds = new Set([...activeIds, ...existingIds])
      const removedDocuments = existing.documents.filter(
        (existingDoc) =>
          existingDoc.ledgerId === context.sharedExpense.ledgerId &&
          !documents.some((doc) => doc.id === existingDoc.id),
      )
      obsoleteDocumentUrls.push(...removedDocuments.map((doc) => doc.url))
      const existingIncomingDocuments = documents.flatMap((doc) => {
        const row = existingDocumentRows.get(doc.id)
        return row ? [{ doc, row }] : []
      })
      const documentsToCreate = documents.filter(
        (doc) => !existingDocumentRows.has(doc.id),
      )

      const oldBalanceRow = await tx.expense.findUnique({
        where: { id: args.expenseId },
        select: balanceExpenseSelect,
      })
      if (!oldBalanceRow) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Expense not found' })
      }
      const oldPairs = getRequiredPairsForStoredExpense({
        id: args.sharedExpenseId,
        expense: oldBalanceRow,
        participants: context.participants,
      })
      const oldPairGroups = await findFriendGroupIdsForPairs(tx, oldPairs)
      const oldPendingGroupIds = pendingFriendGroupIds(context.participants)

      const claimed = await tx.expense.updateMany({
        where: {
          id: args.expenseId,
          ledgerId: context.sharedExpense.ledgerId,
          version: args.expectedVersion,
        },
        data: { version: { increment: 1 } },
      })
      if (claimed.count === 0) {
        throw new SharedExpenseVersionConflictError()
      }

      for (const { doc, row } of existingIncomingDocuments) {
        const updatedDocument = await tx.expenseDocument.updateMany({
          where: {
            id: doc.id,
            ledgerId: context.sharedExpense.ledgerId,
          },
          data: {
            expenseId: args.expenseId,
            url: doc.url,
            fileName: doc.fileName ?? null,
            contentType: doc.contentType ?? null,
            width: doc.width ?? null,
            height: doc.height ?? null,
          },
        })
        if (updatedDocument.count !== 1) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Document does not belong to this shared expense ledger',
          })
        }
        if (row.url !== doc.url) {
          obsoleteDocumentUrls.push(row.url)
        }
      }

      const expenseAmount = conversion.ledgerAmountMinor
      const itemizedRemainder =
        args.expense.itemizedRemainder &&
        canonicalizeItemizedRemainder(args.expense.itemizedRemainder)
      const expensePaidFor =
        args.expense.splitMode === 'ITEMIZED'
          ? computePaidForFromItems(
              args.expense.items ?? [],
              [...allAllowedIds],
              conversion.originalAmount ?? expenseAmount,
              itemizedRemainder ?? undefined,
              args.expenseId,
            ).paidFor
          : args.expense.paidFor

      const incomingItems = args.expense.items ?? []
      const existingItems = existing.items ?? []
      const isLeavingItemized =
        existing.splitMode === 'ITEMIZED' &&
        args.expense.splitMode !== 'ITEMIZED' &&
        existingItems.some((item) => item.paidFor.length > 0)
      const incomingIds = new Set(
        incomingItems.filter((item) => item.id).map((item) => item.id!),
      )
      const existingItemIds = new Set(existingItems.map((item) => item.id))
      const itemsToDelete = existingItems.filter(
        (item) => !incomingIds.has(item.id),
      )

      if (isLeavingItemized) {
        await tx.expenseItemPaidFor.deleteMany({
          where: { expenseItem: { expenseId: args.expenseId } },
        })
      }
      if (itemsToDelete.length > 0) {
        await tx.expenseItem.deleteMany({
          where: { id: { in: itemsToDelete.map((item) => item.id) } },
        })
      }
      for (const item of incomingItems) {
        if (item.id && existingItemIds.has(item.id)) {
          await tx.expenseItem.update({
            where: { id: item.id },
            data: {
              title: item.title,
              unitPrice: item.unitPrice,
              quantity: item.quantity,
              amount: item.amount,
              splitMode: item.splitMode,
            },
          })
          if (!isLeavingItemized) {
            await tx.expenseItemPaidFor.deleteMany({
              where: { expenseItemId: item.id },
            })
            if (item.paidFor.length > 0) {
              await tx.expenseItemPaidFor.createMany({
                data: item.paidFor.map((paidFor) => ({
                  expenseItemId: item.id!,
                  ledgerParticipantId: paidFor.participant,
                  shares: paidFor.shares,
                })),
              })
            }
          }
        } else {
          await tx.expenseItem.create({
            data: {
              id: item.id ?? randomId(),
              expenseId: args.expenseId,
              title: item.title,
              unitPrice: item.unitPrice,
              quantity: item.quantity,
              amount: item.amount,
              splitMode: item.splitMode,
              ...(!isLeavingItemized && item.paidFor.length > 0
                ? {
                    paidFor: {
                      createMany: {
                        data: item.paidFor.map((paidFor) => ({
                          ledgerParticipantId: paidFor.participant,
                          shares: paidFor.shares,
                        })),
                      },
                    },
                  }
                : {}),
            },
          })
        }
      }

      if (args.expense.splitMode === 'ITEMIZED') {
        await tx.expenseItemizedRemainder.deleteMany({
          where: { expenseId: args.expenseId },
        })
        if (itemizedRemainder) {
          await tx.expenseItemizedRemainder.create({
            data: {
              expenseId: args.expenseId,
              splitMode: itemizedRemainder.splitMode,
              allocationMode: itemizedRemainder.allocationMode ?? 'CUSTOM',
              paidFor: {
                createMany: {
                  data: itemizedRemainder.paidFor.map((paidFor) => ({
                    ledgerParticipantId: paidFor.participant,
                    shares: paidFor.shares,
                  })),
                },
              },
            },
          })
        }
      } else {
        await tx.expenseItemizedRemainder.deleteMany({
          where: { expenseId: args.expenseId },
        })
      }

      const existingPaidByIds = new Set(
        existing.paidByList.map((row) => row.ledgerParticipantId),
      )
      const incomingPaidByIds = new Set(
        args.expense.paidByList.map((paidBy) => paidBy.participant),
      )
      const existingPaidForIds = new Set(
        existing.paidFor.map((row) => row.ledgerParticipantId),
      )
      const incomingPaidForIds = new Set(
        expensePaidFor.map((paidFor) => paidFor.participant),
      )

      const updated = await tx.expense.update({
        where: { id: args.expenseId },
        data: {
          expenseDate,
          expenseTimeZone: args.expense.expenseTimeZone,
          amount: expenseAmount,
          originalAmount: conversion.originalAmount,
          originalCurrency: conversion.originalCurrency,
          conversionRate: conversion.conversionRate,
          conversionSource: conversion.conversionSource,
          title: args.expense.title,
          categoryId: args.expense.category,
          paidBySplitMode: args.expense.paidBySplitMode,
          ...(args.expense.paidByList.length > 0
            ? {
                paidByList: {
                  create: args.expense.paidByList
                    .filter(
                      (paidBy) => !existingPaidByIds.has(paidBy.participant),
                    )
                    .map((paidBy) => ({
                      ledgerParticipantId: paidBy.participant,
                      shares: paidBy.shares,
                    })),
                  update: args.expense.paidByList
                    .filter((paidBy) =>
                      existingPaidByIds.has(paidBy.participant),
                    )
                    .map((paidBy) => ({
                      where: {
                        expenseId_ledgerParticipantId: {
                          expenseId: args.expenseId,
                          ledgerParticipantId: paidBy.participant,
                        },
                      },
                      data: { shares: paidBy.shares },
                    })),
                  deleteMany: existing.paidByList
                    .filter(
                      (row) => !incomingPaidByIds.has(row.ledgerParticipantId),
                    )
                    .map((row) => ({
                      ledgerParticipantId: row.ledgerParticipantId,
                    })),
                },
              }
            : {}),
          splitMode: args.expense.splitMode,
          paidFor: {
            create: expensePaidFor
              .filter((paidFor) => !existingPaidForIds.has(paidFor.participant))
              .map((paidFor) => ({
                ledgerParticipantId: paidFor.participant,
                shares: paidFor.shares,
              })),
            update: expensePaidFor
              .filter((paidFor) => existingPaidForIds.has(paidFor.participant))
              .map((paidFor) => ({
                where: {
                  expenseId_ledgerParticipantId: {
                    expenseId: args.expenseId,
                    ledgerParticipantId: paidFor.participant,
                  },
                },
                data: { shares: paidFor.shares },
              })),
            deleteMany: existing.paidFor
              .filter((row) => !incomingPaidForIds.has(row.ledgerParticipantId))
              .map((row) => ({ ledgerParticipantId: row.ledgerParticipantId })),
          },
          documents: {
            ...(documentsToCreate.length > 0
              ? {
                  create: documentsToCreate.map((doc) => ({
                    ...doc,
                    ledgerId: context.sharedExpense.ledgerId,
                  })),
                }
              : {}),
            deleteMany: removedDocuments.map((doc) => ({ id: doc.id })),
          },
          notes: args.expense.notes,
        },
      })

      await tx.sharedExpense.update({
        where: { id: args.sharedExpenseId },
        data: { updatedAt: new Date() },
      })
      await persistSharedExpenseFxSnapshots({
        tx,
        sharedExpenseId: args.sharedExpenseId,
        snapshots: storedFxSnapshots,
      })

      const changeSummary = getExpenseChangeSummary(
        existingSharedExpenseDiffShape(existing),
        resolvedSharedExpenseDiffShape(args.expense, conversion),
        sharedExpenseChangeContext({
          ledger: context.sharedExpense.ledger,
          participants: context.participants,
        }),
      )
      if (changeSummary) {
        await recordSharedExpenseWriteActivity({
          tx,
          sharedExpenseId: args.sharedExpenseId,
          ledgerId: context.sharedExpense.ledgerId,
          ledgerCurrencyCode: context.sharedExpense.ledger.currencyCode,
          type: 'EXPENSE_UPDATED',
          expenseId: args.expenseId,
          expense: args.expense,
          expenseAmount,
          conversion,
          actionAccountId: args.accountId,
          affectedParticipants: collectActivityParticipantIds({
            expense: args.expense,
            paidFor: expensePaidFor,
          }),
          changedFields: changeSummary.changedFields,
          changes: changeSummary.changes,
          boss: notificationBoss,
        })
      }

      const stored = await tx.expense.findUnique({
        where: { id: args.expenseId },
        select: balanceExpenseSelect,
      })
      if (!stored) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Shared expense was not persisted',
        })
      }
      const newPairs = getRequiredPairsForStoredExpense({
        id: args.sharedExpenseId,
        expense: stored,
        participants: context.participants,
      })
      const newPendingGroupIds = pendingFriendGroupIds(context.participants)
      await reconcileSharedExpensePairLedgers({
        tx,
        sharedExpenseId: args.sharedExpenseId,
        currency: context.sharedExpense.ledger.currency,
        currencyCode: context.sharedExpense.ledger.currencyCode,
        oldPairGroups: [...new Set([...oldPairGroups, ...oldPendingGroupIds])],
        pairs: newPairs,
        allowMixedCurrency: true,
        pendingGroupIds: [
          ...new Set([
            ...oldPendingGroupIds,
            ...newPendingGroupIds,
            ...(fx?.pendingPairs.map((pair) => pair.pendingFriendGroupId) ??
              []),
          ]),
        ],
      })

      await assertSharedExpenseFxWriteConsistent({
        tx,
        sharedExpenseId: args.sharedExpenseId,
      })
      return { expenseId: updated.id, version: updated.version }
    })
  } catch (error) {
    // Roll back only newly created permanent copies; staged tmp sources stay
    // intact so the same upload can be retried (e.g. after a version conflict).
    await deleteS3ObjectsBestEffort(
      promoted.createdPermanentUrls,
      '[shared-expenses] failed to delete promoted document after rollback:',
    )
    throw error
  }

  const finalDocumentUrls = new Set(documents.map((doc) => doc.url))
  await deleteS3ObjectsBestEffort(
    obsoleteDocumentUrls.filter((url) => !finalDocumentUrls.has(url)),
    '[shared-expenses] failed to delete obsolete S3 object:',
  )
  await deleteS3ObjectsBestEffort(
    promoted.temporarySourceUrls,
    '[shared-expenses] failed to delete promoted temporary upload:',
  )
  return result
}

export async function deleteSharedExpense(args: {
  sharedExpenseId: string
  accountId: string
  expectedExpenseId?: string | null
  expectedVersion?: number | null
}) {
  const notificationBoss = await getApiBoss()
  const documentUrls = await prisma.$transaction(async (tx) => {
    await lockSharedExpense(tx, args.sharedExpenseId)
    const access = await requireActiveSharedExpenseAccess({
      sharedExpenseId: args.sharedExpenseId,
      accountId: args.accountId,
      client: tx,
    })
    const snapshot = await tx.sharedExpense.findUnique({
      where: { id: args.sharedExpenseId },
      select: {
        expenseId: true,
        expense: {
          select: {
            ...balanceExpenseSelect,
            version: true,
            title: true,
            expenseTimeZone: true,
          },
        },
        participants: {
          select: sharedExpenseParticipantSelect,
        },
      },
    })
    if (!snapshot) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Shared expense not found',
      })
    }
    if (
      args.expectedExpenseId !== undefined &&
      (snapshot.expenseId ?? null) !== args.expectedExpenseId
    ) {
      throw new SharedExpenseVersionConflictError()
    }
    if (
      args.expectedVersion !== undefined &&
      (snapshot.expense?.version ?? null) !== args.expectedVersion
    ) {
      throw new SharedExpenseVersionConflictError()
    }
    await handleSharedExpenseRecurrenceDeletion(tx, {
      sharedExpenseId: args.sharedExpenseId,
    })
    const pairs = getRequiredPairsForStoredExpense({
      id: args.sharedExpenseId,
      expense: snapshot.expense,
      participants: snapshot.participants,
    })
    const pairGroupIds = await findFriendGroupIdsForPairs(tx, pairs)
    await bumpGroupOfflineRevisions(tx, [
      ...new Set([
        ...pairGroupIds,
        ...pendingFriendGroupIds(snapshot.participants),
      ]),
    ])
    if (snapshot.expense) {
      await recordSharedExpenseDeletionActivity({
        tx,
        sharedExpenseId: args.sharedExpenseId,
        ledgerId: access.sharedExpense.ledgerId,
        ledgerCurrencyCode: access.sharedExpense.ledger.currencyCode,
        actorAccountId: args.accountId,
        expense: snapshot.expense,
        affectedParticipants: [
          ...storedExpenseParticipantIds(snapshot.expense),
        ],
        boss: notificationBoss,
      })
    }

    const documents = await tx.expenseDocument.findMany({
      where: { ledgerId: access.sharedExpense.ledgerId },
      select: { url: true },
    })
    await tx.expenseDocument.deleteMany({
      where: { ledgerId: access.sharedExpense.ledgerId },
    })
    await tx.sharedExpense.delete({ where: { id: args.sharedExpenseId } })
    await tx.expense.deleteMany({
      where: { ledgerId: access.sharedExpense.ledgerId },
    })
    await tx.ledger.delete({
      where: { id: access.sharedExpense.ledgerId },
    })
    return documents.map((doc) => doc.url)
  })

  for (const url of documentUrls) {
    try {
      await deleteS3Object(url)
    } catch (err) {
      console.warn(`[shared-expenses] failed to delete S3 object:`, err)
    }
  }
  return {}
}

export async function deleteSharedExpenseDraft(args: {
  sharedExpenseId: string
  accountId: string
}) {
  const preAccess = await requireActiveSharedExpenseAccess({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
  })
  if (preAccess.sharedExpense.expenseId) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Only draft shared expenses can be deleted as drafts',
    })
  }
  await prisma.$transaction(async (tx) => {
    await lockSharedExpense(tx, args.sharedExpenseId)
    const access = await requireActiveSharedExpenseAccess({
      sharedExpenseId: args.sharedExpenseId,
      accountId: args.accountId,
      client: tx,
    })
    if (access.sharedExpense.expenseId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Only draft shared expenses can be deleted as drafts',
      })
    }
    await tx.sharedExpense.delete({ where: { id: args.sharedExpenseId } })
    await tx.ledger.delete({ where: { id: access.sharedExpense.ledgerId } })
  })
  return {}
}
