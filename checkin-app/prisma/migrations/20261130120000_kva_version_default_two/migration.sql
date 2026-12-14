-- The Key Volunteer Agreement in use is version 2 (the Board renumbered 1.1.1 as 2).
-- A column default applies only to a new row, so code still serving is unaffected.
BEGIN;
ALTER TABLE "BoardSettings" ALTER COLUMN "keyVolunteerAgreementVersion" SET DEFAULT 2;
COMMIT;
