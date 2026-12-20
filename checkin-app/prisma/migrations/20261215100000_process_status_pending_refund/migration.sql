BEGIN;

-- Its own migration: Postgres cannot use an enum value in the transaction that adds it,
-- and the next migration's generated status names it.
ALTER TYPE "OrgMembershipProcessStatus" ADD VALUE 'PENDING_REFUND';

COMMIT;
