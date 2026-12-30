BEGIN;

ALTER TABLE "expenses" ADD COLUMN "tip_cents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "expenses" ADD COLUMN "qb_tip_account_id" TEXT;

COMMIT;
