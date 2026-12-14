BEGIN;

ALTER TABLE "in_kind_postings" ADD COLUMN "qb_transient_failures" INTEGER NOT NULL DEFAULT 0;

COMMIT;
