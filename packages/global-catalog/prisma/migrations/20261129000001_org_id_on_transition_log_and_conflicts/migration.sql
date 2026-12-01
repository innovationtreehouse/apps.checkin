BEGIN;

ALTER TABLE "reference_conflicts" ADD COLUMN "org_id" TEXT;
ALTER TABLE "workflow_transition_log" ADD COLUMN "org_id" TEXT;

-- A conflict row names a receipt held in its org's own database, so the
-- catalog has no record of its org. Stamp the org only when the catalog's
-- org-owned tables name exactly one org.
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

DO $$
DECLARE
  conflicts_left BIGINT;
  transitions_left BIGINT;
BEGIN
  SELECT COUNT(*) INTO conflicts_left FROM "reference_conflicts" WHERE "org_id" IS NULL;
  SELECT COUNT(*) INTO transitions_left FROM "workflow_transition_log" WHERE "org_id" IS NULL;
  RAISE NOTICE 'org_id backfill: % reference_conflicts and % workflow_transition_log rows left NULL', conflicts_left, transitions_left;
END $$;

COMMIT;
