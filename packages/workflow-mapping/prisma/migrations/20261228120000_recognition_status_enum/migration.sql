BEGIN;

CREATE TYPE "RecognitionStatus" AS ENUM ('unrecognized', 'recognized', 'provisional', 'non_inventory');

ALTER TABLE "received_receipt_line_statuses" ALTER COLUMN "recognition_status" DROP DEFAULT;
ALTER TABLE "received_receipt_line_statuses" ALTER COLUMN "recognition_status" TYPE "RecognitionStatus" USING "recognition_status"::"RecognitionStatus";
ALTER TABLE "received_receipt_line_statuses" ALTER COLUMN "recognition_status" SET DEFAULT 'unrecognized';

COMMIT;
