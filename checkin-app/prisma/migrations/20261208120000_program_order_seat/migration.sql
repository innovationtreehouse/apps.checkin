BEGIN;

CREATE TABLE "ProgramOrderSeat" (
    "shopifyOrderId" TEXT NOT NULL,
    "programId" INTEGER NOT NULL,
    "personId" INTEGER NOT NULL,
    "seatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProgramOrderSeat_pkey" PRIMARY KEY ("shopifyOrderId","programId","personId")
);

CREATE INDEX "ProgramOrderSeat_personId_idx" ON "ProgramOrderSeat"("personId");

ALTER TABLE "ProgramOrderSeat" ADD CONSTRAINT "ProgramOrderSeat_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ProgramOrderSeat" ADD CONSTRAINT "ProgramOrderSeat_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill every seat peopleSpentBy counts today: places still carrying their order,
-- and places removed or withdrawn whose audit row names the order. An audited person
-- merged away since is followed through PersonMerge to the record that survives.
WITH RECURSIVE merged ("fromId", "toId", depth) AS (
    SELECT "fromId", "toId", 1 FROM "PersonMerge"
    UNION ALL
    SELECT m."fromId", pm."toId", m.depth + 1
    FROM merged m JOIN "PersonMerge" pm ON pm."fromId" = m."toId"
    WHERE m.depth < 50
),
survivor AS (
    SELECT DISTINCT ON ("fromId") "fromId", "toId" FROM merged ORDER BY "fromId", depth DESC
),
audited AS (
    SELECT
        CASE WHEN a."action" = 'DELETE' THEN a."oldData" ->> 'shopifyOrderId' ELSE a."newData" ->> 'shopifyOrderId' END AS "shopifyOrderId",
        a."secondaryAffectedEntity" AS "programId",
        a."affectedEntityId" AS "personId",
        a."timestamp" AS "seatedAt"
    FROM "AuditLog" a
    WHERE a."tableName" = 'ProgramParticipant'
      AND a."secondaryAffectedEntity" IS NOT NULL
      AND (
          (a."action" = 'DELETE' AND jsonb_typeof(a."oldData" -> 'shopifyOrderId') = 'string')
          OR (a."action" = 'EDIT' AND a."newData" ->> 'status' = 'WITHDRAWN' AND jsonb_typeof(a."newData" -> 'shopifyOrderId') = 'string')
      )
),
seats AS (
    SELECT "shopifyOrderId", "programId", "personId", CURRENT_TIMESTAMP AS "seatedAt"
    FROM "ProgramParticipant"
    WHERE "shopifyOrderId" IS NOT NULL
      AND "status" IN ('ACTIVE', 'WITHDRAWN')
      AND "inventoryHeldAt" IS NULL
    UNION ALL
    SELECT a."shopifyOrderId", a."programId", COALESCE(s."toId", a."personId"), a."seatedAt"
    FROM audited a LEFT JOIN survivor s ON s."fromId" = a."personId"
)
INSERT INTO "ProgramOrderSeat" ("shopifyOrderId", "programId", "personId", "seatedAt")
SELECT s."shopifyOrderId", s."programId", s."personId", MIN(s."seatedAt")
FROM seats s
JOIN "Person" p ON p."id" = s."personId"
JOIN "Program" g ON g."id" = s."programId"
GROUP BY s."shopifyOrderId", s."programId", s."personId"
ON CONFLICT DO NOTHING;

COMMIT;
