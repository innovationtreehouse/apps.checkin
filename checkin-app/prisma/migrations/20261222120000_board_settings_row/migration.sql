BEGIN;

-- The settings row every BoardSettings writer updates or locks. A row already there is left as it is.
INSERT INTO "BoardSettings" ("id", "updatedAt")
VALUES (1, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;

COMMIT;
