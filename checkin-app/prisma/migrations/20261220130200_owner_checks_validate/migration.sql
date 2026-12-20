-- Validates the owner checks against the rows already there. VALIDATE takes a lock that
-- lets reads and writes go on, so it runs in its own transaction after the brief add.
BEGIN;

ALTER TABLE "OrgMembershipProcess" VALIDATE CONSTRAINT "process_household_owner";
ALTER TABLE "OrgMembershipProcess" VALIDATE CONSTRAINT "process_check_review_owner";
ALTER TABLE "OrgMembershipProcess" VALIDATE CONSTRAINT "process_person_owner";
ALTER TABLE "SigningRequest" VALIDATE CONSTRAINT "signing_request_one_owner";

COMMIT;
