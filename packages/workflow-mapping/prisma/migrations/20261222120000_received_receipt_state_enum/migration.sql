BEGIN;

CREATE TYPE "ReceivedReceiptState" AS ENUM ('pending_review', 'applying', 'apply_failed', 'resolved', 'closed_by_hand');

ALTER TABLE "received_receipts" ALTER COLUMN "state" DROP DEFAULT;
ALTER TABLE "received_receipts" ALTER COLUMN "state" TYPE "ReceivedReceiptState" USING "state"::"ReceivedReceiptState";
ALTER TABLE "received_receipts" ALTER COLUMN "state" SET DEFAULT 'pending_review';

COMMIT;
