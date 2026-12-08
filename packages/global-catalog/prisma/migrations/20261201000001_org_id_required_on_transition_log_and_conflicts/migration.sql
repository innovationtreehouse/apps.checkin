BEGIN;

-- Stamp the deployment's sole org, only when every org id the catalog holds is the same one.
UPDATE "reference_conflicts" AS c
SET "org_id" = sole."org_id"
FROM (
  SELECT MIN(o."org_id") AS "org_id"
  FROM (
    SELECT "org_id" FROM "item_reference_proposals"
    UNION SELECT "org_id" FROM "conversion_challenges"
    UNION SELECT "org_id" FROM "provisional_items"
    UNION SELECT "org_id" FROM "provisional_part_mapping_log"
    UNION SELECT "org_id" FROM "org_events"
    UNION SELECT "org_id" FROM "reference_conflicts" WHERE "org_id" IS NOT NULL
    UNION SELECT "org_id" FROM "workflow_transition_log" WHERE "org_id" IS NOT NULL
  ) AS o
  HAVING COUNT(DISTINCT o."org_id") = 1
) AS sole
WHERE c."org_id" IS NULL;

UPDATE "workflow_transition_log" AS t
SET "org_id" = p."org_id"
FROM "item_reference_proposals" AS p
WHERE t."org_id" IS NULL AND t."workflow_type" = 'item_reference_proposal' AND t."record_id" = p."id";

UPDATE "workflow_transition_log" AS t
SET "org_id" = p."org_id"
FROM "provisional_items" AS p
WHERE t."org_id" IS NULL AND t."workflow_type" = 'provisional_item_proposal' AND t."record_id" = p."id";

UPDATE "workflow_transition_log" AS t
SET "org_id" = c."org_id"
FROM "conversion_challenges" AS c
WHERE t."org_id" IS NULL AND t."workflow_type" = 'conversion_challenge' AND t."record_id" = c."id";

UPDATE "workflow_transition_log" AS t
SET "org_id" = c."org_id"
FROM "reference_conflicts" AS c
WHERE t."org_id" IS NULL AND t."workflow_type" = 'reference_conflict' AND t."record_id" = c."id";

-- A transition whose record no longer exists takes the sole org.
UPDATE "workflow_transition_log" AS t
SET "org_id" = sole."org_id"
FROM (
  SELECT MIN(o."org_id") AS "org_id"
  FROM (
    SELECT "org_id" FROM "item_reference_proposals"
    UNION SELECT "org_id" FROM "conversion_challenges"
    UNION SELECT "org_id" FROM "provisional_items"
    UNION SELECT "org_id" FROM "provisional_part_mapping_log"
    UNION SELECT "org_id" FROM "org_events"
    UNION SELECT "org_id" FROM "reference_conflicts" WHERE "org_id" IS NOT NULL
    UNION SELECT "org_id" FROM "workflow_transition_log" WHERE "org_id" IS NOT NULL
  ) AS o
  HAVING COUNT(DISTINCT o."org_id") = 1
) AS sole
WHERE t."org_id" IS NULL;

-- Rows still NULL here belong to a deployment whose catalog names several orgs
-- (or none); stop rather than guess which org owns them.
DO $$
DECLARE
  conflicts_left BIGINT;
  transitions_left BIGINT;
BEGIN
  SELECT COUNT(*) INTO conflicts_left FROM "reference_conflicts" WHERE "org_id" IS NULL;
  SELECT COUNT(*) INTO transitions_left FROM "workflow_transition_log" WHERE "org_id" IS NULL;
  IF conflicts_left > 0 OR transitions_left > 0 THEN
    RAISE EXCEPTION 'org_id backfill could not resolve % reference_conflicts and % workflow_transition_log rows: the catalog does not name exactly one org. Stamp these rows by hand, then rerun.', conflicts_left, transitions_left;
  END IF;
END $$;

ALTER TABLE "reference_conflicts" ALTER COLUMN "org_id" SET NOT NULL;
ALTER TABLE "workflow_transition_log" ALTER COLUMN "org_id" SET NOT NULL;

COMMIT;
