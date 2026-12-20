BEGIN;

CREATE TYPE "PayoutReconciliationStatus" AS ENUM ('WAITING', 'OPEN', 'MATCHED', 'POSTED', 'RESOLVED');

ALTER TABLE "payout_reconciliations" ALTER COLUMN "status" TYPE "PayoutReconciliationStatus" USING "status"::"PayoutReconciliationStatus";

COMMIT;
