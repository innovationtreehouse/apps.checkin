-- Remove the Board's edit saved under the check-in email's old key; no code reads it.
BEGIN;
DELETE FROM "EmailTemplate" WHERE "key" = 'checkin.receipt';
COMMIT;
