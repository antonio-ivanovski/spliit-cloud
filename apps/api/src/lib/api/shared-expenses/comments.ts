import { TRPCError } from '@trpc/server'

import { prisma, type Prisma } from '@spliit/db'

import { buildExpenseCommentActivityData } from '../activities'
import { getApiBoss } from '../boss'
import { CREATE_OPERATIONS, runIdempotentCreate } from '../idempotency'
import { randomId } from '../shared'
import { requireActiveSharedExpenseAccess } from './access'
import { recordSharedExpenseActivity } from './activity'

async function requireActiveCanonicalSharedExpense(args: {
  sharedExpenseId: string
  accountId: string
  client?: Prisma.TransactionClient | typeof prisma
}) {
  const access = await requireActiveSharedExpenseAccess({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
    client: args.client,
  })
  if (!access.sharedExpense.expenseId) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Expense not found',
    })
  }
  return {
    ledgerId: access.sharedExpense.ledgerId,
    expenseId: access.sharedExpense.expenseId,
  }
}

function toCommentOutput(comment: {
  id: string
  authorAccountId: string | null
  authorName: string
  text: string
  createdAt: Date
  authorImage: string | null
}) {
  return {
    id: comment.id,
    body: comment.text,
    createdAt: comment.createdAt,
    author: {
      accountId: comment.authorAccountId,
      name: comment.authorName,
      image: comment.authorImage,
    },
    canDelete: true,
  }
}

export async function listSharedExpenseComments(args: {
  sharedExpenseId: string
  accountId: string
}) {
  const { expenseId } = await requireActiveCanonicalSharedExpense(args)
  const comments = await prisma.expenseComment.findMany({
    where: { expenseId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      expenseId: true,
      authorAccountId: true,
      authorName: true,
      authorAccount: { select: { image: true } },
      text: true,
      createdAt: true,
    },
  })
  return {
    comments: comments.map(({ authorAccount, ...comment }) => ({
      ...toCommentOutput({
        ...comment,
        authorImage: authorAccount?.image ?? null,
      }),
      canDelete: comment.authorAccountId === args.accountId,
    })),
  }
}

export async function createSharedExpenseComment(args: {
  sharedExpenseId: string
  requestId: string
  body: string
  accountId: string
  accountName: string
}) {
  const { value } = await runIdempotentCreate({
    accountId: args.accountId,
    operation: CREATE_OPERATIONS.sharedExpenseComment,
    requestId: args.requestId,
    input: {
      sharedExpenseId: args.sharedExpenseId,
      body: args.body,
    },
    prepare: getApiBoss,
    execute: async (tx, notificationBoss) => {
      const { expenseId } = await requireActiveCanonicalSharedExpense({
        sharedExpenseId: args.sharedExpenseId,
        accountId: args.accountId,
        client: tx,
      })
      const expense = await tx.expense.findUnique({
        where: { id: expenseId },
        select: { title: true },
      })
      if (!expense) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Expense not found' })
      }
      const comment = await tx.expenseComment.create({
        data: {
          id: randomId(),
          expenseId,
          authorAccountId: args.accountId,
          authorName: args.accountName,
          text: args.body,
        },
        select: {
          id: true,
          authorAccountId: true,
          authorName: true,
          text: true,
          createdAt: true,
          authorAccount: { select: { image: true } },
        },
      })
      // Shared comments live in the participant-scoped activity feed and
      // notify only active participants (never previous commenters or other
      // ledger participants who are not part of this shared expense).
      await recordSharedExpenseActivity({
        tx,
        sharedExpenseId: args.sharedExpenseId,
        type: 'EXPENSE_COMMENTED',
        actorAccountId: args.accountId,
        expenseId,
        expenseCommentId: comment.id,
        data: buildExpenseCommentActivityData({
          commentId: comment.id,
          expenseTitle: expense.title,
          authorName: args.accountName,
          excerpt: args.body,
        }),
        boss: notificationBoss,
      })
      return {
        comment: toCommentOutput({
          id: comment.id,
          authorAccountId: comment.authorAccountId,
          authorName: comment.authorName,
          text: comment.text,
          createdAt: comment.createdAt,
          authorImage: comment.authorAccount?.image ?? null,
        }),
      }
    },
  })
  return value
}

export async function deleteSharedExpenseComment(args: {
  sharedExpenseId: string
  commentId: string
  accountId: string
}) {
  const { expenseId, ledgerId } = await requireActiveCanonicalSharedExpense({
    sharedExpenseId: args.sharedExpenseId,
    accountId: args.accountId,
  })
  const comment = await prisma.expenseComment.findFirst({
    where: {
      id: args.commentId,
      expenseId,
      expense: { ledgerId },
    },
    select: { id: true, authorAccountId: true },
  })
  if (!comment) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Comment not found' })
  }
  if (comment.authorAccountId !== args.accountId) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Only the author can delete this comment',
    })
  }
  await prisma.expenseComment.delete({ where: { id: comment.id } })
  return {}
}
