-- The enum stage column becomes the receipt's state of record: it takes the text column's value wherever the two differ, refuses a null, and is indexed for the reads that filter on it.
BEGIN;

UPDATE "receipt_details" SET "stage" = "state"::"receipt_state"
WHERE "stage" IS DISTINCT FROM "state"::"receipt_state";

ALTER TABLE "receipt_details" ALTER COLUMN "stage" SET DEFAULT 'uploaded';
ALTER TABLE "receipt_details" ALTER COLUMN "stage" SET NOT NULL;

CREATE INDEX IF NOT EXISTS "receipt_details_org_id_stage_idx" ON "receipt_details"("org_id", "stage");

COMMIT;
