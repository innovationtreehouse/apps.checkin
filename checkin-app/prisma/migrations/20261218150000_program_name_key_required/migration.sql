BEGIN;

-- Code from before the key existed could insert a program without one, or rename it and keep the old key, so every key is recomputed.
-- Cleared first: a unique index is checked row by row, so a stale key could refuse a correct one mid-update.
UPDATE "Program" SET "nameKey" = NULL;

-- Trims the characters JavaScript's String.prototype.trim does, so the key matches lib/programs/nameKey.ts.
-- Fails, and rolls back whole, if two programs in one membership year share a name ignoring case and outer spaces.
UPDATE "Program" SET "nameKey" = lower(regexp_replace("name", '^[\t\n\v\f\r    -     　﻿]+|[\t\n\v\f\r    -     　﻿]+$', '', 'g'));

ALTER TABLE "Program" ALTER COLUMN "nameKey" SET NOT NULL;

COMMIT;
