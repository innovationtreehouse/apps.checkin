-- An expense booked on a signed note keeps the reason there is no receipt; the note flag is true exactly when there is one.
BEGIN;

ALTER TABLE "expenses" ADD COLUMN "note_in_lieu_reason" TEXT;

ALTER TABLE "expenses" ADD CONSTRAINT "expenses_note_in_lieu_check"
  CHECK ("note_in_lieu_of_receipt" = ("note_in_lieu_reason" IS NOT NULL));

COMMIT;
