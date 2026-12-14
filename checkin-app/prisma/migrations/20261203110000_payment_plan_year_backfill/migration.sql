BEGIN;

-- A payment-plan or scholarship request with no stored year is for 2026-27 (owner's ruling).
-- Runs before 20261203120000_membership_process_year, which refuses any open request with no year.
UPDATE "OrgMembershipProcess"
SET "paymentPlanYear" = 2026
WHERE "isPaymentPlanRequested" AND "paymentPlanYear" IS NULL;

COMMIT;
