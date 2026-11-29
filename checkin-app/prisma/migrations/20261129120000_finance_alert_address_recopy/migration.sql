-- Copies the legacy alert address into the finance list wherever the two differ,
-- so a save made through the legacy column reaches the finance list.
BEGIN;

UPDATE "BoardSettings"
SET "financeAlertEmailAddress" = "alertEmailAddress"
WHERE "financeAlertEmailAddress" IS DISTINCT FROM "alertEmailAddress";

COMMIT;
