import { RecurringExpenseSeriesStatus, type Prisma } from '@spliit/db'

export type SharedExpenseRecurrenceDeletionGuardArgs = {
  sharedExpenseId: string
}

export type SharedExpenseRecurrenceDeletionGuardResult = {
  seriesId: string | null
  cancelled: boolean
}

/**
 * Must run inside the same transaction that deletes a SharedExpense occurrence,
 * after the occurrence row is locked and before it is deleted. It locks the
 * owning recurrence series (serializing with publication guards), and cancels a
 * live series when the occurrence being deleted is its last live linked row. If
 * another live occurrence remains the series stays live.
 */
export async function handleSharedExpenseRecurrenceDeletion(
  tx: Prisma.TransactionClient,
  args: SharedExpenseRecurrenceDeletionGuardArgs,
): Promise<SharedExpenseRecurrenceDeletionGuardResult> {
  const occurrence = await tx.sharedExpense.findUnique({
    where: { id: args.sharedExpenseId },
    select: { recurringSeriesId: true },
  })
  const seriesId = occurrence?.recurringSeriesId ?? null
  if (!seriesId) return { seriesId: null, cancelled: false }

  await tx.$queryRaw`SELECT "id" FROM "SharedExpenseRecurringSeries" WHERE "id" = ${seriesId} FOR UPDATE`
  const series = await tx.sharedExpenseRecurringSeries.findUnique({
    where: { id: seriesId },
    select: { id: true, status: true },
  })
  if (
    !series ||
    (series.status !== RecurringExpenseSeriesStatus.ACTIVE &&
      series.status !== RecurringExpenseSeriesStatus.PAUSED)
  ) {
    return { seriesId, cancelled: false }
  }

  const remainingLiveOccurrences = await tx.sharedExpense.count({
    where: {
      recurringSeriesId: seriesId,
      id: { not: args.sharedExpenseId },
      expenseId: { not: null },
    },
  })
  if (remainingLiveOccurrences > 0) {
    return { seriesId, cancelled: false }
  }

  await tx.sharedExpenseRecurringSeries.update({
    where: { id: seriesId },
    data: {
      status: RecurringExpenseSeriesStatus.CANCELLED,
      version: { increment: 1 },
      templateVersion: { increment: 1 },
    },
  })
  console.warn(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'warning',
      component: 'shared-expense-recurrence-deletion',
      message:
        'cancelled recurring shared-expense series after deleting last linked occurrence',
      seriesId,
    }),
  )
  return { seriesId, cancelled: true }
}
