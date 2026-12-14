-- Drops the retired per-person suppression flag and the BoardSettings email copy
-- columns; email copy lives in EmailTemplate.
BEGIN;

ALTER TABLE "Person" DROP COLUMN "emailSuppressed";

ALTER TABLE "BoardSettings"
    DROP COLUMN "scholarshipAckSubject",
    DROP COLUMN "scholarshipAckMembershipBody",
    DROP COLUMN "scholarshipAckProgramBody",
    DROP COLUMN "outreachOpeningSubject",
    DROP COLUMN "outreachOpeningBody",
    DROP COLUMN "outreachReminderSubject",
    DROP COLUMN "outreachReminderBody";

COMMIT;
