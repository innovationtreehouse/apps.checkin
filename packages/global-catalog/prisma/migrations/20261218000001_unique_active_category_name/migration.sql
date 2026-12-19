BEGIN;

-- The oldest active category keeps a shared name; each later one takes its id as a suffix, so the index below cannot fail.
DO $$
DECLARE
  dup RECORD;
  new_name TEXT;
BEGIN
  FOR dup IN
    SELECT c."id", c."name" FROM "categories" c
    WHERE c."archived_at" IS NULL
      AND EXISTS (SELECT 1 FROM "categories" o WHERE o."archived_at" IS NULL AND o."name" = c."name" AND o."id" < c."id")
    ORDER BY c."id"
  LOOP
    new_name := dup."name" || ' (id ' || dup."id" || ')';
    WHILE EXISTS (SELECT 1 FROM "categories" WHERE "archived_at" IS NULL AND "name" = new_name) LOOP
      new_name := new_name || ' (id ' || dup."id" || ')';
    END LOOP;
    UPDATE "categories" SET "name" = new_name WHERE "id" = dup."id";
    RAISE NOTICE 'Active category % shared the name %; renamed to %', dup."id", quote_literal(dup."name"), quote_literal(new_name);
  END LOOP;
END $$;

CREATE UNIQUE INDEX "categories_active_name_key" ON "categories"("name") WHERE "archived_at" IS NULL;

COMMIT;
