BEGIN;

CREATE TYPE "ReceiptMailItemStatus" AS ENUM ('held', 'deferred', 'assigned', 'discarded', 'refused');

ALTER TABLE "receipt_mail_items" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "receipt_mail_items" ALTER COLUMN "status" TYPE "ReceiptMailItemStatus" USING "status"::"ReceiptMailItemStatus";
ALTER TABLE "receipt_mail_items" ALTER COLUMN "status" SET DEFAULT 'held';

COMMIT;
