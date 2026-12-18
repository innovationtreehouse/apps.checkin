-- The enum stage column becomes the receipt's state of record: it takes the text column's value wherever the two differ, then refuses a null.
BEGIN;

UPDATE "receipt_details" SET "stage" = "state"::"receipt_state"
WHERE "stage" IS DISTINCT FROM "state"::"receipt_state";

ALTER TABLE "receipt_details" ALTER COLUMN "stage" SET DEFAULT 'uploaded';
ALTER TABLE "receipt_details" ALTER COLUMN "stage" SET NOT NULL;

COMMIT;
