BEGIN;

ALTER TABLE "payout_reconciliations" ADD COLUMN "qb_fault_text" TEXT;

COMMIT;
