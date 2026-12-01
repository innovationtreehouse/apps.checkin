BEGIN;

ALTER TABLE "expenses" ADD COLUMN "qb_fault_text" TEXT;

COMMIT;
