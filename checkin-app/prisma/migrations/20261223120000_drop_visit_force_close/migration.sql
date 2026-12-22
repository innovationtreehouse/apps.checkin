BEGIN;

ALTER TABLE "Visit"
  DROP COLUMN "forceCloseWarnedAt",
  DROP COLUMN "forceCloseToken",
  DROP COLUMN "forceCloseActorId";

COMMIT;
