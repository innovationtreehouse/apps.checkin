BEGIN;

-- Stop with the offending names rather than fail on an anonymous index error.
DO $$
DECLARE
  names TEXT;
BEGIN
  SELECT string_agg(name, ', ') INTO names
  FROM (SELECT name FROM "items" WHERE archived_at IS NULL GROUP BY name HAVING COUNT(*) > 1) d;

  IF names IS NOT NULL THEN
    RAISE EXCEPTION 'Duplicate active item names block the unique index: [%]. Rename or archive the extra items, then rerun.', names;
  END IF;
END $$;

CREATE UNIQUE INDEX "items_active_name_key" ON "items"("name") WHERE "archived_at" IS NULL;

COMMIT;
