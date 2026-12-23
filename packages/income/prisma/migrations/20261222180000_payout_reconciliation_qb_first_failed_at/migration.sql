BEGIN;

ALTER TABLE "payout_reconciliations" ADD COLUMN "qb_first_failed_at" TIMESTAMP(3);

-- Exactly updated_at: the Problems list keyed each recorded dismissal by it.
UPDATE "payout_reconciliations"
SET "qb_first_failed_at" = "updated_at"
WHERE "status" = 'OPEN' AND "kind" IN ('POST_FAILED', 'OVER_CAP');

COMMIT;
