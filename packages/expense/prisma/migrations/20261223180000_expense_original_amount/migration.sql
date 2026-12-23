-- The printed currency and total of a receipt that is not in US dollars.
BEGIN;

ALTER TABLE "expenses" ADD COLUMN "original_currency" TEXT, ADD COLUMN "original_total_cents" INTEGER;

COMMIT;
