-- CreateTable
CREATE TABLE "SharedExpense" (
    "id" TEXT NOT NULL,
    "ledgerId" TEXT NOT NULL,
    "expenseId" TEXT,
    "createdByAccountId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SharedExpense_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SharedExpenseParticipant" (
    "id" TEXT NOT NULL,
    "sharedExpenseId" TEXT NOT NULL,
    "ledgerParticipantId" TEXT NOT NULL,
    "accountId" TEXT,
    "removedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SharedExpenseParticipant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SharedExpense_ledgerId_key" ON "SharedExpense"("ledgerId");

-- CreateIndex
CREATE UNIQUE INDEX "SharedExpense_expenseId_key" ON "SharedExpense"("expenseId");

-- CreateIndex
CREATE INDEX "SharedExpense_createdByAccountId_idx" ON "SharedExpense"("createdByAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "SharedExpenseParticipant_ledgerParticipantId_key" ON "SharedExpenseParticipant"("ledgerParticipantId");

-- CreateIndex
CREATE INDEX "SharedExpenseParticipant_sharedExpenseId_idx" ON "SharedExpenseParticipant"("sharedExpenseId");

-- CreateIndex
CREATE INDEX "SharedExpenseParticipant_accountId_idx" ON "SharedExpenseParticipant"("accountId");

-- AddForeignKey
ALTER TABLE "SharedExpense" ADD CONSTRAINT "SharedExpense_ledgerId_fkey" FOREIGN KEY ("ledgerId") REFERENCES "Ledger"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SharedExpense" ADD CONSTRAINT "SharedExpense_expenseId_fkey" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SharedExpense" ADD CONSTRAINT "SharedExpense_createdByAccountId_fkey" FOREIGN KEY ("createdByAccountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SharedExpenseParticipant" ADD CONSTRAINT "SharedExpenseParticipant_sharedExpenseId_fkey" FOREIGN KEY ("sharedExpenseId") REFERENCES "SharedExpense"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SharedExpenseParticipant" ADD CONSTRAINT "SharedExpenseParticipant_ledgerParticipantId_fkey" FOREIGN KEY ("ledgerParticipantId") REFERENCES "LedgerParticipant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SharedExpenseParticipant" ADD CONSTRAINT "SharedExpenseParticipant_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE;
