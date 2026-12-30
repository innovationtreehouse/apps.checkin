BEGIN;

-- AlterTable
ALTER TABLE "ProgramParticipant" ADD COLUMN "claimedFullPriceCents" INTEGER;

COMMIT;
