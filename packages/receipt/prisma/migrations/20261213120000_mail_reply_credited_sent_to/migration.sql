-- The people whose credited copy of a mailed message's reply is handed to the email outbox.
BEGIN;

ALTER TABLE "receipt_mail_replies" ADD COLUMN "credited_sent_to" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];

COMMIT;
