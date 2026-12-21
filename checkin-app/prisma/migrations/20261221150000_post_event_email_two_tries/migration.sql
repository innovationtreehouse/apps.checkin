-- An unsent post-event email with 2 to 4 failed tries is past the 2-try cap and has no Problems note: end its tries and note it, as a run does at the cap.
-- Its tries are set to 5 so no running server sends it again.
BEGIN;

WITH ended AS (
    UPDATE "Event" e
    SET "postEventEmailAttempts" = 5
    FROM (
        SELECT "id", "postEventEmailAttempts" AS "tries"
        FROM "Event"
        WHERE "postEventEmailSent" = false
          AND "attendanceConfirmedAt" IS NULL
          AND "postEventEmailClaimedAt" IS NULL
          AND "programId" IS NOT NULL
          AND "postEventEmailAttempts" BETWEEN 2 AND 4
        FOR UPDATE
    ) due
    WHERE e."id" = due."id"
    RETURNING e."id", e."name", due."tries"
)
INSERT INTO "IntegrationErrorLog" ("source", "message", "context")
SELECT
    'post-event-email',
    'Post-event email for "' || "name" || '" (event ' || "id" || ') failed ' || "tries" || ' times; no more attempts. Remind the program lead to confirm attendance.',
    jsonb_build_object('eventId', "id")
FROM ended;

COMMIT;
