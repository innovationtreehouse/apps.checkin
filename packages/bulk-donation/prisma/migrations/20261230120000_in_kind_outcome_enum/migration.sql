BEGIN;

CREATE TYPE "InKindOutcome" AS ENUM ('ACCEPTED', 'REFUSED', 'RETURNED');

ALTER TABLE "in_kind_donations"
  ALTER COLUMN "decision_outcome" TYPE "InKindOutcome" USING "decision_outcome"::"InKindOutcome";

ALTER TABLE "manual_in_kind_donations"
  ALTER COLUMN "decision_outcome" TYPE "InKindOutcome" USING "decision_outcome"::"InKindOutcome";

COMMIT;
