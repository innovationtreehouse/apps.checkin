-- Copies a set legacy alert address into the finance list wherever the two differ,
-- so a save made through the legacy column reaches the finance list. An unset
-- legacy address never clears a set finance list.
BEGIN;

UPDATE "BoardSettings"
SET "financeAlertEmailAddress" = "alertEmailAddress"
WHERE "alertEmailAddress" IS NOT NULL
  AND "financeAlertEmailAddress" IS DISTINCT FROM "alertEmailAddress";

COMMIT;
