BEGIN;

-- AlterTable
ALTER TABLE "org_settings" ADD COLUMN "qb_wait_warning_days" INTEGER NOT NULL DEFAULT 7;

COMMIT;
