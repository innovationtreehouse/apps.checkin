BEGIN;
ALTER TABLE "expense_outcome_notices" DROP COLUMN "attempts";
COMMIT;
