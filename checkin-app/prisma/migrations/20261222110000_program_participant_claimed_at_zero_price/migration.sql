BEGIN;

-- AlterTable
ALTER TABLE "ProgramParticipant" ADD COLUMN "claimedAtZeroPrice" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
