BEGIN;

ALTER TABLE "in_kind_donations" DROP COLUMN "capital_submitted_at";

ALTER TABLE "manual_in_kind_donations" DROP COLUMN "capital_submitted_at";

COMMIT;
