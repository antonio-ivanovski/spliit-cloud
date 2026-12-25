-- AlterTable
ALTER TABLE "SharedExpense" ADD COLUMN     "fxSnapshots" JSONB;

-- AlterTable
ALTER TABLE "SharedExpenseParticipant" ADD COLUMN     "pendingFriendGroupId" TEXT;

-- CreateIndex
CREATE INDEX "SharedExpenseParticipant_pendingFriendGroupId_idx" ON "SharedExpenseParticipant"("pendingFriendGroupId");
