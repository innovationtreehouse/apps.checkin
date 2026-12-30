-- The text state column is no longer written: `stage` holds a receipt's state. A row created without it holds null, which its CHECK passes.
BEGIN;

ALTER TABLE "receipt_details" ALTER COLUMN "state" DROP NOT NULL,
  ALTER COLUMN "state" DROP DEFAULT;

COMMIT;
