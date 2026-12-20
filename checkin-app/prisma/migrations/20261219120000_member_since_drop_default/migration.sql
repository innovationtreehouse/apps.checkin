BEGIN;

-- Writers set memberSince to the org's day; the UTC default would give a later day after the org's evening.
ALTER TABLE "OrgMembership" ALTER COLUMN "memberSince" DROP DEFAULT;

COMMIT;
