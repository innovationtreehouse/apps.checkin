BEGIN;

ALTER TABLE "in_kind_postings" ADD COLUMN "qb_fault_text" TEXT;

COMMIT;
