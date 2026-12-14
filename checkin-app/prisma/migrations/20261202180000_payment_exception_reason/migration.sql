BEGIN;
ALTER TABLE "PaymentException" ADD COLUMN "reason" TEXT;
COMMIT;
