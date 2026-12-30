BEGIN;

CREATE TYPE "BulkSendItemStatus" AS ENUM ('queued', 'sending', 'sent', 'failed', 'skipped_denied', 'skipped_not_member', 'skipped_not_audience');

ALTER TABLE "BulkSendItem" ALTER COLUMN "status" TYPE "BulkSendItemStatus" USING "status"::"BulkSendItemStatus";

COMMIT;
