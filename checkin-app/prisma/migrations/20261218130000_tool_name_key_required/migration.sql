BEGIN;

-- The key each tool's name would take, trimmed as in lib/shop/toolName.ts.
CREATE TEMP TABLE tool_key ON COMMIT DROP AS
SELECT "id", lower(regexp_replace("name", '^[\t\n\v\f\r    -     　﻿]+|[\t\n\v\f\r    -     　﻿]+$', '', 'g')) AS k FROM "Tool" WHERE "nameKey" IS NULL;

-- A keyless tool takes its name's key when the name is not blank and no other tool holds or claims that key first.
UPDATE "Tool" t SET "nameKey" = tk.k
FROM tool_key tk
WHERE t."id" = tk."id" AND tk.k <> ''
  AND NOT EXISTS (SELECT 1 FROM "Tool" o WHERE o."nameKey" = tk.k)
  AND NOT EXISTS (SELECT 1 FROM tool_key c WHERE c.k = tk.k AND c."id" < tk."id");

-- Lists the tools left keyless: a blank name, or a name another tool holds.
DO $$
DECLARE
    leftover TEXT;
BEGIN
    SELECT string_agg(format('%L (id %s)', "name", "id"), ', ' ORDER BY "id") INTO leftover FROM "Tool" WHERE "nameKey" IS NULL;
    IF leftover IS NOT NULL THEN
        RAISE NOTICE 'Tools with a blank or shared name, keyed by id until the Board renames them: %', leftover;
    END IF;
END $$;

-- Postgres checks a NOT VALID constraint on every updated row, so the blank-name check is lifted for this backfill and restored NOT VALID.
ALTER TABLE "Tool" DROP CONSTRAINT "Tool_name_not_blank";

-- A tab then the id: unique, and no trimmed name can produce it, so it never blocks a real name.
UPDATE "Tool" SET "nameKey" = E'\t' || "id" WHERE "nameKey" IS NULL;

ALTER TABLE "Tool" ADD CONSTRAINT "Tool_name_not_blank" CHECK (regexp_replace("name", '^[\t\n\v\f\r    -     　﻿]+|[\t\n\v\f\r    -     　﻿]+$', '', 'g') <> '') NOT VALID;

ALTER TABLE "Tool" ALTER COLUMN "nameKey" SET NOT NULL;

COMMIT;
