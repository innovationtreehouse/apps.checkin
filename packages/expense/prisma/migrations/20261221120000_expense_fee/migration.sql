BEGIN;

ALTER TABLE "expenses" ADD COLUMN "fee_cents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "expenses" ADD COLUMN "qb_fee_account_id" TEXT;

COMMIT;
