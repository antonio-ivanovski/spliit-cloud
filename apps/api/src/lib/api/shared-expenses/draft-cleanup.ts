import { prisma } from '@spliit/db'

import { deleteS3Object } from '../../../routes/upload'
import { lockSharedExpense } from './access'

/** Abandoned draft shared expenses are eligible after seven days. */
export const SHARED_EXPENSE_DRAFT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const CLEANUP_BATCH_SIZE = 100

type DraftCleanupOutcome =
  | { status: 'expired'; documentUrls: string[] }
  | { status: 'skipped' }

export type SharedExpenseDraftCleanupResult = {
  due: number
  expired: number
  skipped: number
  failed: number
}

async function expireDraftIfStillEligible(args: {
  sharedExpenseId: string
  cutoff: Date
}): Promise<DraftCleanupOutcome> {
  return prisma.$transaction(async (tx): Promise<DraftCleanupOutcome> => {
    // Serialize with publish/delete mutations that take the same row lock.
    await lockSharedExpense(tx, args.sharedExpenseId)
    const draft = await tx.sharedExpense.findUnique({
      where: { id: args.sharedExpenseId },
      select: {
        id: true,
        ledgerId: true,
        expenseId: true,
        updatedAt: true,
      },
    })
    if (!draft) return { status: 'skipped' }
    if (draft.expenseId !== null) return { status: 'skipped' }
    if (draft.updatedAt.getTime() > args.cutoff.getTime()) {
      return { status: 'skipped' }
    }

    const documents = await tx.expenseDocument.findMany({
      where: { ledgerId: draft.ledgerId },
      select: { url: true },
    })
    // ExpenseDocument does not cascade from Ledger and restricts deletion, so
    // remove the draft's ledger-owned rows before deleting the ledger itself.
    await tx.expenseDocument.deleteMany({
      where: { ledgerId: draft.ledgerId },
    })
    await tx.sharedExpense.delete({ where: { id: draft.id } })
    await tx.ledger.delete({ where: { id: draft.ledgerId } })

    return {
      status: 'expired',
      documentUrls: [...new Set(documents.map((document) => document.url))],
    }
  })
}

/**
 * Expire one bounded page of abandoned draft shared expenses.
 *
 * Candidates are selected once by stale `updatedAt` with `expenseId: null`,
 * then each draft is relocked with `lockSharedExpense` and rechecked before
 * deletion. A draft published between selection and locking is skipped, and
 * owned document rows/objects are removed only for drafts still unpublished.
 */
export async function runSharedExpenseDraftCleanup(
  now = new Date(),
): Promise<SharedExpenseDraftCleanupResult> {
  const cutoff = new Date(now.getTime() - SHARED_EXPENSE_DRAFT_RETENTION_MS)
  const candidates = await prisma.sharedExpense.findMany({
    where: {
      expenseId: null,
      updatedAt: { lte: cutoff },
    },
    select: { id: true },
    orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
    take: CLEANUP_BATCH_SIZE,
  })

  let expired = 0
  let skipped = 0
  let failed = 0
  for (const candidate of candidates) {
    try {
      const outcome = await expireDraftIfStillEligible({
        sharedExpenseId: candidate.id,
        cutoff,
      })
      if (outcome.status === 'skipped') {
        skipped++
        continue
      }
      expired++
      for (const url of outcome.documentUrls) {
        try {
          await deleteS3Object(url)
        } catch {
          // Never log the attachment URL or provider error; both may echo the
          // object key.
          console.warn(
            '[shared-expenses] failed to delete an expired draft document',
          )
        }
      }
    } catch {
      failed++
      // One failing draft must not stop the rest of the bounded page.
      console.warn('[shared-expenses] failed to expire an abandoned draft')
    }
  }

  return { due: candidates.length, expired, skipped, failed }
}
