-- The enum stage column becomes the expense's state of record: it takes the text column's value wherever the two differ, refuses a null, and is indexed for the reads that filter on it.
BEGIN;

UPDATE "expenses" SET "stage" = "state"::"expense_state"
WHERE "stage" IS DISTINCT FROM "state"::"expense_state";

ALTER TABLE "expenses" ALTER COLUMN "stage" SET DEFAULT 'pending';
ALTER TABLE "expenses" ALTER COLUMN "stage" SET NOT NULL;

CREATE INDEX "expenses_org_id_stage_submitted_at_idx" ON "expenses"("org_id", "stage", "submitted_at" DESC);

COMMIT;
