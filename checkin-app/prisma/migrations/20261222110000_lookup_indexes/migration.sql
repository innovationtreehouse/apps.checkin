-- no-transaction: CREATE INDEX CONCURRENTLY cannot run inside a transaction.
-- CONCURRENTLY keeps check-ins, enrollments and payments flowing during the builds; each DROP clears an invalid index a killed build leaves behind.
DROP INDEX IF EXISTS "Program_leadMentorId_idx";
CREATE INDEX CONCURRENTLY "Program_leadMentorId_idx" ON "Program"("leadMentorId");
DROP INDEX IF EXISTS "ProgramVolunteer_personId_idx";
CREATE INDEX CONCURRENTLY "ProgramVolunteer_personId_idx" ON "ProgramVolunteer"("personId");
DROP INDEX IF EXISTS "ProgramParticipant_personId_idx";
CREATE INDEX CONCURRENTLY "ProgramParticipant_personId_idx" ON "ProgramParticipant"("personId");
DROP INDEX IF EXISTS "Event_programId_idx";
CREATE INDEX CONCURRENTLY "Event_programId_idx" ON "Event"("programId");
DROP INDEX IF EXISTS "Visit_associatedEventId_idx";
CREATE INDEX CONCURRENTLY "Visit_associatedEventId_idx" ON "Visit"("associatedEventId");
DROP INDEX IF EXISTS "Visit_arrivedAt_idx";
CREATE INDEX CONCURRENTLY "Visit_arrivedAt_idx" ON "Visit"("arrivedAt");
DROP INDEX IF EXISTS "ProgramParticipant_shopifyOrderId_idx";
CREATE INDEX CONCURRENTLY "ProgramParticipant_shopifyOrderId_idx" ON "ProgramParticipant"("shopifyOrderId");
DROP INDEX IF EXISTS "OrgMembershipProcess_shopifyOrderId_idx";
CREATE INDEX CONCURRENTLY "OrgMembershipProcess_shopifyOrderId_idx" ON "OrgMembershipProcess"("shopifyOrderId");
