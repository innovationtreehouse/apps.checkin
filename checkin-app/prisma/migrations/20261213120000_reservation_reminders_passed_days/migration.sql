-- Data only. On each run whose confirmation deadline is still ahead, records
-- every scheduled reminder day earlier than the organization's today as sent,
-- so the nightly reminder never sends a day an editor was told would not go
-- out. A reminder day that is today stays unsent and goes out tonight.
BEGIN;
UPDATE "Program" AS p
SET "confirmationRemindersSent" = ARRAY(
    SELECT DISTINCT d
    FROM unnest(p."confirmationRemindersSent" || ARRAY(
        SELECT r FROM unnest(p."confirmationReminderDays") AS r
        WHERE p."confirmationDeadline" - r < t.today
    )) AS d
    ORDER BY d DESC
)
FROM (
    SELECT (now() AT TIME ZONE COALESCE((SELECT "timezone" FROM "AppSettings" WHERE "id" = 1), 'America/Chicago'))::date AS today
) AS t
WHERE p."confirmationDeadline" > t.today;
COMMIT;
