-- no-transaction: CREATE INDEX CONCURRENTLY cannot run inside a transaction.
--
-- The nightly membership reconcile looks up a process's audit rows by
-- table and entity id; without this index each lookup scans every audit row.
--
-- CONCURRENTLY: AuditLog is a large, append-heavy table, and a plain index build
-- would block every audited write for the whole build. The DROP makes a retry
-- safe: a CONCURRENTLY build killed mid-way leaves an invalid index behind.
DROP INDEX CONCURRENTLY IF EXISTS "AuditLog_tableName_affectedEntityId_idx";
CREATE INDEX CONCURRENTLY "AuditLog_tableName_affectedEntityId_idx" ON "AuditLog"("tableName", "affectedEntityId");
