-- Copy the Board's edit of the check-in and check-out email to its new key.
-- The old row stays so pods still on the old key keep serving it.
BEGIN;
INSERT INTO "EmailTemplate" ("key", "subject", "body", "updatedBy", "updatedAt")
SELECT 'checkin.visit', "subject", "body", "updatedBy", "updatedAt"
FROM "EmailTemplate"
WHERE "key" = 'checkin.receipt'
ON CONFLICT ("key") DO NOTHING;
COMMIT;
