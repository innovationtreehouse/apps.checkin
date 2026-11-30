-- RESERVED: a place a leader holds that the family has not confirmed (program
-- rollover, #1248). Additive; no row takes the value until its writers ship.
-- Postgres allows ADD VALUE inside a transaction; this migration does not use it.
BEGIN;

ALTER TYPE "ProgramParticipantStatus" ADD VALUE 'RESERVED';

COMMIT;
