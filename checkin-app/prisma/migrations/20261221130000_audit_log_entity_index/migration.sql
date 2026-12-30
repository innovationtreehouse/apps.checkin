-- no-transaction: CREATE INDEX CONCURRENTLY cannot run inside a transaction.
-- CONCURRENTLY keeps audited writes flowing during the build; the DROP clears an invalid index a killed build leaves behind.
DROP INDEX IF EXISTS "AuditLog_tableName_affectedEntityId_idx";
CREATE INDEX CONCURRENTLY "AuditLog_tableName_affectedEntityId_idx" ON "AuditLog"("tableName", "affectedEntityId");
