-- AlterTable
ALTER TABLE "Group" ADD COLUMN     "deletionRequestedAt" TIMESTAMP(3),
ADD COLUMN     "deletionRequestedById" TEXT,
ADD COLUMN     "scheduledDeletionAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Group_scheduledDeletionAt_idx" ON "Group"("scheduledDeletionAt");

-- A writer may have passed the application check before the deletion request
-- acquired the group lock. Serialize financial writes and joins on that same
-- row, so that they either precede the emailed snapshot or roll back. Do not
-- guard creator FK anonymization during account erasure.
CREATE FUNCTION spliit_guard_pending_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deadline timestamp;
  ledger_id text;
BEGIN
  IF TG_TABLE_NAME = 'GroupMember' THEN
    SELECT "scheduledDeletionAt" INTO deadline FROM "Group"
      WHERE id = NEW."groupId" FOR NO KEY UPDATE;
  ELSE
    IF TG_TABLE_NAME = 'Ledger' THEN
      ledger_id := OLD.id;
    ELSIF TG_TABLE_NAME = 'Expense' THEN
      ledger_id := COALESCE(NEW."ledgerId", OLD."ledgerId");
    ELSE
      SELECT "ledgerId" INTO ledger_id FROM "Expense"
        WHERE id = COALESCE(NEW."expenseId", OLD."expenseId");
    END IF;
    SELECT "scheduledDeletionAt" INTO deadline FROM "Group"
      WHERE "ledgerId" = ledger_id FOR NO KEY UPDATE;
  END IF;
  IF deadline IS NOT NULL THEN
    RAISE EXCEPTION 'Group is pending deletion' USING ERRCODE = '23514';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE TRIGGER guard_pending_expense
BEFORE INSERT OR DELETE OR UPDATE OF amount, "splitMode", "paidBySplitMode", version, "ledgerId"
ON "Expense" FOR EACH ROW EXECUTE FUNCTION spliit_guard_pending_deletion();

CREATE TRIGGER guard_pending_paid_by BEFORE INSERT OR DELETE OR UPDATE
ON "ExpensePaidBy" FOR EACH ROW EXECUTE FUNCTION spliit_guard_pending_deletion();

CREATE TRIGGER guard_pending_paid_for BEFORE INSERT OR DELETE OR UPDATE
ON "ExpensePaidFor" FOR EACH ROW EXECUTE FUNCTION spliit_guard_pending_deletion();

CREATE TRIGGER guard_pending_currency BEFORE UPDATE OF currency, "currencyCode"
ON "Ledger" FOR EACH ROW EXECUTE FUNCTION spliit_guard_pending_deletion();

CREATE TRIGGER guard_pending_join BEFORE INSERT OR UPDATE OF status
ON "GroupMember" FOR EACH ROW WHEN (NEW.status = 'ACTIVE')
EXECUTE FUNCTION spliit_guard_pending_deletion();
