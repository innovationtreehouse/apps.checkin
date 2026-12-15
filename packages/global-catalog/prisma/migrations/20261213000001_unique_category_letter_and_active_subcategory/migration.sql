BEGIN;

-- Stop with the offending values rather than fail on an anonymous index error.
DO $$
DECLARE
  letters TEXT;
  numbers TEXT;
  names TEXT;
BEGIN
  SELECT string_agg(letter, ', ') INTO letters
  FROM (SELECT letter FROM "categories" GROUP BY letter HAVING COUNT(*) > 1) d;

  SELECT string_agg(category_id || '/' || number, ', ') INTO numbers
  FROM (
    SELECT category_id, number FROM "subcategories"
    WHERE archived_at IS NULL GROUP BY category_id, number HAVING COUNT(*) > 1
  ) d;

  SELECT string_agg(category_id || '/' || name, ', ') INTO names
  FROM (
    SELECT category_id, name FROM "subcategories"
    WHERE archived_at IS NULL GROUP BY category_id, name HAVING COUNT(*) > 1
  ) d;

  IF letters IS NOT NULL OR numbers IS NOT NULL OR names IS NOT NULL THEN
    RAISE EXCEPTION 'Duplicate catalog codes block the unique indexes. Category letters: [%]. Active subcategory category/number: [%]. Active subcategory category/name: [%]. Give each a distinct value or archive the extra subcategory, then rerun.',
      COALESCE(letters, ''), COALESCE(numbers, ''), COALESCE(names, '');
  END IF;
END $$;

CREATE UNIQUE INDEX "categories_letter_key" ON "categories"("letter");

CREATE UNIQUE INDEX "subcategories_active_number_key" ON "subcategories"("category_id", "number") WHERE "archived_at" IS NULL;

CREATE UNIQUE INDEX "subcategories_active_name_key" ON "subcategories"("category_id", "name") WHERE "archived_at" IS NULL;

COMMIT;
