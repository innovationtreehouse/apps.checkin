BEGIN;

-- Nullable: code still serving the deploy drain creates tools without it.
ALTER TABLE "Tool" ADD COLUMN "nameKey" TEXT;

-- Trims the characters JavaScript's String.prototype.trim does, so the key matches lib/shop/toolName.ts.
UPDATE "Tool" SET "nameKey" = lower(regexp_replace("name", '^[\t\n\v\f\r    -     　﻿]+|[\t\n\v\f\r    -     　﻿]+$', '', 'g'));

-- Refuses, renaming and merging nothing, while a tool's name is blank or two tools share a
-- name ignoring case and outer spaces.
DO $$
DECLARE
    blank TEXT;
    shared TEXT;
BEGIN
    SELECT string_agg(format('id %s', "id"), ', ' ORDER BY "id") INTO blank FROM "Tool" WHERE "nameKey" = '';
    IF blank IS NOT NULL THEN
        RAISE EXCEPTION 'Tools with a blank name: %. Give each a name before releasing.', blank;
    END IF;
    SELECT string_agg(clash, '; ') INTO shared FROM (
        SELECT string_agg(format('%L (id %s)', "name", "id"), ', ' ORDER BY "id") AS clash
        FROM "Tool" GROUP BY "nameKey" HAVING count(*) > 1
    ) clashes;
    IF shared IS NOT NULL THEN
        RAISE EXCEPTION 'Tools that share a name: %. Rename all but one of each before releasing.', shared;
    END IF;
END $$;

CREATE UNIQUE INDEX "Tool_nameKey_key" ON "Tool"("nameKey");

ALTER TABLE "Tool" ADD CONSTRAINT "Tool_name_not_blank" CHECK (regexp_replace("name", '^[\t\n\v\f\r    -     　﻿]+|[\t\n\v\f\r    -     　﻿]+$', '', 'g') <> '');

COMMIT;
