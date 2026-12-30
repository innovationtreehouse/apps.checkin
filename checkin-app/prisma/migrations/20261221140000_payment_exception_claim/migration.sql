BEGIN;
ALTER TABLE "PaymentException" ADD COLUMN "claimedAt" TIMESTAMP(3), ADD COLUMN "claimedById" INTEGER;

-- An already-acknowledged problem's claimer is whoever acknowledged it last, per the audit log.
UPDATE "PaymentException" e
SET "claimedById" = a."actorId", "claimedAt" = a."timestamp"
FROM (
    SELECT DISTINCT ON ("affectedEntityId") "affectedEntityId", "actorId", "timestamp"
    FROM "AuditLog"
    WHERE "tableName" = 'PaymentException' AND "newData"->>'status' = 'ACKNOWLEDGED' AND "actorSystem" IS NULL
    ORDER BY "affectedEntityId", "timestamp" DESC
) a
WHERE a."affectedEntityId" = e."id" AND e."status" = 'ACKNOWLEDGED';
COMMIT;
