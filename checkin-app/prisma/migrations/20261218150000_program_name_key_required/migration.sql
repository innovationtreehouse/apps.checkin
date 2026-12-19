BEGIN;

-- Code from before the key existed could insert a program without one, or rename it and keep the old key, so every key is recomputed.
-- Cleared first: a unique index is checked row by row, so a stale key could refuse a correct one mid-update.
UPDATE "Program" SET "nameKey" = NULL;

-- The key each program's name would take, trimmed as in lib/programs/nameKey.ts.
CREATE TEMP TABLE program_key ON COMMIT DROP AS
SELECT "id", "appliesToYear", lower(regexp_replace("name", '^[\t\n\v\f\r    -     　﻿]+|[\t\n\v\f\r    -     　﻿]+$', '', 'g')) AS k FROM "Program";

-- A program takes its name's key unless an older program in its membership year claims the same key.
UPDATE "Program" p SET "nameKey" = pk.k
FROM program_key pk
WHERE p."id" = pk."id"
  AND NOT EXISTS (SELECT 1 FROM program_key c WHERE c.k = pk.k AND c."appliesToYear" = pk."appliesToYear" AND c."id" < pk."id");

-- Lists the programs left keyless: their name is already held in their membership year.
DO $$
DECLARE
    leftover TEXT;
BEGIN
    SELECT string_agg(format('%L (id %s, year %s)', "name", "id", "appliesToYear"), ', ' ORDER BY "id") INTO leftover FROM "Program" WHERE "nameKey" IS NULL;
    IF leftover IS NOT NULL THEN
        RAISE NOTICE 'Programs sharing a name in their membership year, keyed by id until the Board renames them: %', leftover;
    END IF;
END $$;

-- A tab then the id: unique, and no trimmed name can produce it, so it never blocks a real name.
UPDATE "Program" SET "nameKey" = E'\t' || "id" WHERE "nameKey" IS NULL;

ALTER TABLE "Program" ALTER COLUMN "nameKey" SET NOT NULL;

COMMIT;
