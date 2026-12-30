-- Every program and every session has a leader, and a person who leads one cannot be deleted.
BEGIN;

ALTER TABLE "Program" ALTER COLUMN "leadMentorId" SET NOT NULL;
ALTER TABLE "Program" DROP CONSTRAINT "Program_leadMentorId_fkey";
ALTER TABLE "Program" ADD CONSTRAINT "Program_leadMentorId_fkey" FOREIGN KEY ("leadMentorId") REFERENCES "Person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ProgramInstance" ALTER COLUMN "leadMentorId" SET NOT NULL;
ALTER TABLE "ProgramInstance" DROP CONSTRAINT "ProgramInstance_leadMentorId_fkey";
ALTER TABLE "ProgramInstance" ADD CONSTRAINT "ProgramInstance_leadMentorId_fkey" FOREIGN KEY ("leadMentorId") REFERENCES "Person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
