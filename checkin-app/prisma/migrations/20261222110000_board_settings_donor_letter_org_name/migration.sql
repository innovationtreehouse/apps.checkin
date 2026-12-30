BEGIN;

ALTER TABLE "BoardSettings" ADD COLUMN "donorLetterOrgName" TEXT;

COMMIT;
