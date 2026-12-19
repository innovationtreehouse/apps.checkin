BEGIN;

ALTER TABLE "receipts" ADD COLUMN "donor_email" TEXT;
ALTER TABLE "receipts" ADD COLUMN "donor_no_email" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
