BEGIN;

ALTER TABLE "OrgMembershipProcess" DROP CONSTRAINT IF EXISTS "OrgMembershipProcess_noteAckById_fkey";

ALTER TABLE "OrgMembershipProcess"
    DROP COLUMN "intakeNoteSnapshot",
    DROP COLUMN "noteAckById",
    DROP COLUMN "noteAckAt";

ALTER TABLE "Household" DROP COLUMN "intakeNotes";

COMMIT;
