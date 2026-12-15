BEGIN;

-- Nullable: code still serving the deploy drain creates tools without it.
ALTER TABLE "Tool" ADD COLUMN "nameKey" TEXT;

-- Trims the characters JavaScript's String.prototype.trim does, so the key matches lib/shop/toolName.ts.
UPDATE "Tool" SET "nameKey" = lower(regexp_replace("name", '^[\t\n\v\f\r    -     　﻿]+|[\t\n\v\f\r    -     　﻿]+$', '', 'g'));

-- Lists every blank or shared name (ignoring case and outer spaces) and leaves the tools as they are.
DO $$
DECLARE
    blank TEXT;
    shared TEXT;
BEGIN
    SELECT string_agg(format('id %s', "id"), ', ' ORDER BY "id") INTO blank FROM "Tool" WHERE "nameKey" = '';
    IF blank IS NOT NULL THEN
        RAISE NOTICE 'Tools with a blank name, left for the Board to rename: %', blank;
    END IF;
    SELECT string_agg(clash, '; ') INTO shared FROM (
        SELECT string_agg(format('%L (id %s)', "name", "id"), ', ' ORDER BY "id") AS clash
        FROM "Tool" WHERE "nameKey" <> '' GROUP BY "nameKey" HAVING count(*) > 1
    ) clashes;
    IF shared IS NOT NULL THEN
        RAISE NOTICE 'Tools that share a name, left for the Board to rename: %', shared;
    END IF;
END $$;

-- A blank name, and every repeat of a shared name after its lowest id, keeps no key until the tool is renamed.
UPDATE "Tool" SET "nameKey" = NULL WHERE "nameKey" = '';
UPDATE "Tool" t SET "nameKey" = NULL
WHERE EXISTS (SELECT 1 FROM "Tool" o WHERE o."nameKey" = t."nameKey" AND o."id" < t."id");

CREATE UNIQUE INDEX "Tool_nameKey_key" ON "Tool"("nameKey");

-- NOT VALID: checks new and edited rows only, so a blank name already stored stays for the Board to fix.
ALTER TABLE "Tool" ADD CONSTRAINT "Tool_name_not_blank" CHECK (regexp_replace("name", '^[\t\n\v\f\r    -     　﻿]+|[\t\n\v\f\r    -     　﻿]+$', '', 'g') <> '') NOT VALID;

COMMIT;
