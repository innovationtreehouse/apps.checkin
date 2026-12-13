BEGIN;
-- A failed or unanswered first send waits for one automatic retry until this time.
ALTER TABLE "email_outbox" ADD COLUMN "auto_retry_by" TIMESTAMP(3);
COMMIT;
