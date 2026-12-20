-- The receipt stage column names only the receipt machine's states, and an enum copy of it starts beside it.
BEGIN;

DO $$
DECLARE
  bad INTEGER;
BEGIN
  SELECT COUNT(*) INTO bad FROM "receipt_details"
  WHERE "state" NOT IN ('uploaded', 'ocr_queued', 'auto_upload', 'ocr_failed', 'duplicate_flagged', 'validation_failed',
                        'submitter_review', 'financial_review', 'flow_error', 'receipt_finalized', 'discarded', 'rejected');
  IF bad > 0 THEN
    RAISE EXCEPTION 'receipt_state_check: % receipt_details rows hold a state the receipt machine does not name', bad;
  END IF;
END $$;

ALTER TABLE "receipt_details" ADD CONSTRAINT "receipt_details_state_check"
  CHECK ("state" IN ('uploaded', 'ocr_queued', 'auto_upload', 'ocr_failed', 'duplicate_flagged', 'validation_failed',
                     'submitter_review', 'financial_review', 'flow_error', 'receipt_finalized', 'discarded', 'rejected'));

CREATE TYPE "receipt_state" AS ENUM ('uploaded', 'ocr_queued', 'auto_upload', 'ocr_failed', 'duplicate_flagged', 'validation_failed',
                                     'submitter_review', 'financial_review', 'flow_error', 'receipt_finalized', 'discarded', 'rejected');

ALTER TABLE "receipt_details" ADD COLUMN "stage" "receipt_state";

UPDATE "receipt_details" SET "stage" = "state"::"receipt_state";

COMMIT;
