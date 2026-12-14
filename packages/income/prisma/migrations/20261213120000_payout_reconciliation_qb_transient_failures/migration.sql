BEGIN;

ALTER TABLE "payout_reconciliations" ADD COLUMN "qb_transient_failures" INTEGER NOT NULL DEFAULT 0;

COMMIT;
