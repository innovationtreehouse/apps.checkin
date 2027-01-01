BEGIN;
ALTER TABLE "receipt_details" DROP CONSTRAINT "receipt_details_note_check";
ALTER TABLE "receipt_details" DROP COLUMN "note_reason", DROP COLUMN "note_payment_type";
COMMIT;
