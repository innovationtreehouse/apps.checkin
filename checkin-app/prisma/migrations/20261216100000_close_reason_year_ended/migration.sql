BEGIN;

-- Its own migration: Postgres cannot use an enum value in the transaction that adds it,
-- and the next migration's copy of closed agreements names it.
ALTER TYPE "CloseReason" ADD VALUE 'YEAR_ENDED';

COMMIT;
