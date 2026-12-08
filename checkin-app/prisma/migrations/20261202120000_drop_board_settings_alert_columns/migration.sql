-- Drops the BoardSettings alert and scholarship-notify addresses; every role is
-- emailed at its list address.
BEGIN;

ALTER TABLE "BoardSettings"
    DROP COLUMN "alertEmailAddress",
    DROP COLUMN "scholarshipNotifyEmail";

COMMIT;
