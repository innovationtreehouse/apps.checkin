BEGIN;

-- >>> YEAR REFILL START
-- Rows the previous release created during release 1's deploy carry no year.
-- Paid household rows: the year the family bought.
UPDATE "OrgMembershipProcess"
SET "membershipYear" = "appliesToYear"
WHERE kind IN ('INITIAL', 'RENEWAL') AND "paidAt" IS NOT NULL AND "membershipYear" IS NULL;

-- Unpaid household rows: 2026-2027, the owner's fixed year for every application not yet paid.
UPDATE "OrgMembershipProcess"
SET "membershipYear" = 2026
WHERE kind IN ('INITIAL', 'RENEWAL') AND "paidAt" IS NULL AND "membershipYear" IS NULL;

-- Agreements: 2026-2027, the owner's fixed year for those opened during release 1's deploy.
UPDATE "OrgMembershipProcess"
SET "membershipYear" = 2026
WHERE kind = 'PERSON_AGREEMENT' AND "membershipYear" IS NULL;
-- <<< YEAR REFILL END

ALTER TABLE "OrgMembershipProcess" ADD CONSTRAINT "process_has_year"
  CHECK (kind NOT IN ('INITIAL', 'RENEWAL', 'PERSON_AGREEMENT', 'MEMBERSHIP_RESIGN') OR "membershipYear" IS NOT NULL);

COMMIT;
