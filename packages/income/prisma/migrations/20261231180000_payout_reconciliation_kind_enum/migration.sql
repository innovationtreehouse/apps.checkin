BEGIN;

CREATE TYPE "PayoutReconciliationKind" AS ENUM ('NO_DEPOSIT', 'AMBIGUOUS_DEPOSIT', 'TXN_SUM_MISMATCH', 'DRIFT', 'POST_FAILED', 'OVER_CAP', 'NEEDS_MAPPING', 'HAND_LOADED', 'PAYOUT_NOT_PAID');

ALTER TABLE "payout_reconciliations" ALTER COLUMN "kind" TYPE "PayoutReconciliationKind" USING "kind"::"PayoutReconciliationKind";

COMMIT;
