BEGIN;

ALTER TABLE "BoardSettings" ADD COLUMN "taxIdNumber" TEXT;

COMMIT;
