BEGIN;

ALTER TABLE "BoardSettings" DROP COLUMN "alertEmailAddress",
DROP COLUMN "scholarshipNotifyEmail";

COMMIT;
