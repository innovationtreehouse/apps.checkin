BEGIN;

CREATE TYPE "ExpenseProvisionalResolutionKind" AS ENUM ('approved', 'mapped_to_existing', 'rejected');

ALTER TABLE "provisional_resolutions" ALTER COLUMN "kind" TYPE "ExpenseProvisionalResolutionKind" USING "kind"::"ExpenseProvisionalResolutionKind";

COMMIT;
