BEGIN;

-- AlterTable
ALTER TABLE "BoardSettings" ADD COLUMN "financeAlertEmailBouncedAt" TIMESTAMP(3),
ADD COLUMN "boardEmailBouncedAt" TIMESTAMP(3),
ADD COLUMN "sysadminEmailBouncedAt" TIMESTAMP(3),
ADD COLUMN "bgReviewerEmailBouncedAt" TIMESTAMP(3);

COMMIT;
