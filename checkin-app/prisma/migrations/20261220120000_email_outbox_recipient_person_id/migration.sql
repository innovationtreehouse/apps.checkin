BEGIN;

-- The person a notice of a change is for, so each send and Retry reads their current address.
ALTER TABLE "email_outbox" ADD COLUMN "recipient_person_id" INTEGER;

COMMIT;
