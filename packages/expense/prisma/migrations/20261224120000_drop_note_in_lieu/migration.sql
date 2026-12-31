BEGIN;

ALTER TABLE "expenses" DROP CONSTRAINT "expenses_note_in_lieu_check";

ALTER TABLE "expenses" DROP COLUMN "note_in_lieu_reason",
DROP COLUMN "note_in_lieu_of_receipt";

ALTER TABLE "org_settings" DROP COLUMN "note_in_lieu_limit_cents";

COMMIT;
