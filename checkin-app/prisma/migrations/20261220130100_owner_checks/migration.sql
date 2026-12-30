-- Who owns each row, by kind. Added NOT VALID, which checks every new write at once and
-- takes the table lock only briefly; the next migration validates the rows already there.
-- The nightly drift report's classes owner-rule, signing-request-ownerless and
-- signing-request-disagrees list every row these would refuse.
BEGIN;

-- Joining applications, renewals and household re-signs belong to the household alone.
ALTER TABLE "OrgMembershipProcess" ADD CONSTRAINT "process_household_owner"
  CHECK (kind NOT IN ('INITIAL', 'RENEWAL', 'MEMBERSHIP_RESIGN') OR ("orgMembershipId" IS NOT NULL AND "subjectPersonId" IS NULL)) NOT VALID;

-- A check review names its person, or the household that asked for it until a reviewer names one.
ALTER TABLE "OrgMembershipProcess" ADD CONSTRAINT "process_check_review_owner"
  CHECK (kind <> 'PERSON_BG' OR "subjectPersonId" IS NOT NULL OR "requestedForHouseholdId" IS NOT NULL) NOT VALID;

-- A person's agreement names that person.
ALTER TABLE "OrgMembershipProcess" ADD CONSTRAINT "process_person_owner"
  CHECK (kind NOT IN ('PERSON_AGREEMENT', 'KEY_VOLUNTEER_AGREEMENT') OR "subjectPersonId" IS NOT NULL) NOT VALID;

-- A signing request is the household's or one person's, never both or neither.
ALTER TABLE "SigningRequest" ADD CONSTRAINT "signing_request_one_owner"
  CHECK (num_nonnulls("orgMembershipId", "subjectPersonId") = 1) NOT VALID;

COMMIT;
