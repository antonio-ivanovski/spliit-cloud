/*
  Warnings:

  - A unique constraint covering the columns `[recurringSeriesId,recurrenceSequence]` on the table `SharedExpense` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "SharedExpense" ADD COLUMN     "recurrenceSequence" INTEGER,
ADD COLUMN     "recurringSeriesId" TEXT;

-- CreateTable
CREATE TABLE "SharedExpenseRecurringSeries" (
    "id" TEXT NOT NULL,
    "creatorAccountId" TEXT,
    "timeZone" TEXT NOT NULL,
    "anchorTimeMinutes" INTEGER NOT NULL,
    "frequency" "RecurrenceFrequency" NOT NULL,
    "interval" INTEGER NOT NULL,
    "anchorDate" DATE NOT NULL,
    "anchorSequence" INTEGER NOT NULL DEFAULT 1,
    "nextOccurrenceDate" DATE NOT NULL,
    "nextOccurrenceOrdinal" INTEGER NOT NULL DEFAULT 2,
    "endType" "RecurrenceEndType" NOT NULL DEFAULT 'INDEFINITE',
    "occurrenceLimit" INTEGER,
    "endDate" DATE,
    "occurrencesCreated" INTEGER NOT NULL DEFAULT 1,
    "status" "RecurringExpenseSeriesStatus" NOT NULL DEFAULT 'ACTIVE',
    "template" JSONB NOT NULL,
    "templateVersion" INTEGER NOT NULL DEFAULT 1,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SharedExpenseRecurringSeries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SharedExpenseRecurringSeries_creatorAccountId_idx" ON "SharedExpenseRecurringSeries"("creatorAccountId");

-- CreateIndex
CREATE INDEX "SharedExpenseRecurringSeries_status_nextOccurrenceDate_idx" ON "SharedExpenseRecurringSeries"("status", "nextOccurrenceDate");

-- CreateIndex
CREATE INDEX "SharedExpenseRecurringSeries_anchorDate_idx" ON "SharedExpenseRecurringSeries"("anchorDate");

-- CreateIndex
CREATE INDEX "SharedExpense_recurringSeriesId_recurrenceSequence_idx" ON "SharedExpense"("recurringSeriesId", "recurrenceSequence");

-- CreateIndex
CREATE UNIQUE INDEX "SharedExpense_recurringSeriesId_recurrenceSequence_key" ON "SharedExpense"("recurringSeriesId", "recurrenceSequence");

-- AddForeignKey
ALTER TABLE "SharedExpense" ADD CONSTRAINT "SharedExpense_recurringSeriesId_fkey" FOREIGN KEY ("recurringSeriesId") REFERENCES "SharedExpenseRecurringSeries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SharedExpenseRecurringSeries" ADD CONSTRAINT "SharedExpenseRecurringSeries_creatorAccountId_fkey" FOREIGN KEY ("creatorAccountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE;
