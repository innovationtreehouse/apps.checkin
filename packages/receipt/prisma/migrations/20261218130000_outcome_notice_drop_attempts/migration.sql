BEGIN;

ALTER TABLE "receipt_outcome_notices" DROP COLUMN "attempts";

COMMIT;
