-- A process's or signing request's subject person cannot be deleted while the row names them:
-- the owner checks refuse a null subject, so the delete fails on this key, which a merge maps to a refusal.
BEGIN;

ALTER TABLE "OrgMembershipProcess" DROP CONSTRAINT "OrgMembershipProcess_subjectPersonId_fkey";
ALTER TABLE "OrgMembershipProcess" ADD CONSTRAINT "OrgMembershipProcess_subjectPersonId_fkey"
    FOREIGN KEY ("subjectPersonId") REFERENCES "Person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "SigningRequest" DROP CONSTRAINT "SigningRequest_subjectPersonId_fkey";
ALTER TABLE "SigningRequest" ADD CONSTRAINT "SigningRequest_subjectPersonId_fkey"
    FOREIGN KEY ("subjectPersonId") REFERENCES "Person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
