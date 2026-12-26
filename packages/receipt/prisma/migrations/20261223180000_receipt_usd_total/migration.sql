-- The dollar total finance enters on a receipt in another currency.
BEGIN;

ALTER TABLE "receipt_details" ADD COLUMN "usd_total_cents" INTEGER;

COMMIT;
