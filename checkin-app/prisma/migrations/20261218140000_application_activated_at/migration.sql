BEGIN;

-- When a household application first became ACTIVE. Nullable: code still serving the
-- deploy drain writes none, and the drift report fills what it misses.
ALTER TABLE "OrgMembershipProcess" ADD COLUMN "activatedAt" TIMESTAMP(3);

-- >>> ACTIVATED BACKFILL START
-- An ACTIVE application's latest entry into ACTIVE, from its audit rows, else the time it reached its step.
UPDATE "OrgMembershipProcess" p
SET "activatedAt" = COALESCE(s.activated, p."stageEnteredAt", p."createdAt")
FROM (
    SELECT q."id", max(a."timestamp") AS activated
    FROM "OrgMembershipProcess" q
    LEFT JOIN "AuditLog" a
      ON a."tableName" = 'OrgMembershipProcess'
     AND a."affectedEntityId" = q."id"
     AND a."newData" ->> 'status' = 'ACTIVE'
     AND (a."oldData" ->> 'status') IS DISTINCT FROM 'ACTIVE'
    WHERE q."status" = 'ACTIVE' AND q."kind" IN ('INITIAL', 'RENEWAL')
    GROUP BY q."id"
) s
WHERE s."id" = p."id" AND p."activatedAt" IS NULL;
-- >>> ACTIVATED BACKFILL END

COMMIT;
