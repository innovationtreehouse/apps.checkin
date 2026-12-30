-- A signed note stands in for a lost receipt: why there is none, and how the purchase was paid. Both are set, or neither is.
BEGIN;

ALTER TABLE "receipt_details" ADD COLUMN "note_reason" TEXT, ADD COLUMN "note_payment_type" TEXT;

ALTER TABLE "receipt_details" ADD CONSTRAINT "receipt_details_note_check"
  CHECK (("note_reason" IS NULL) = ("note_payment_type" IS NULL));

COMMIT;
