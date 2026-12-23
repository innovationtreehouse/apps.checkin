-- feeHelpRequest holds what these two columns recorded. Audit rows keep the old keys in newData.
BEGIN;

ALTER TABLE "ProgramParticipant"
  DROP COLUMN "isPaymentPlanRequested",
  DROP COLUMN "paymentPlanDeniedAt";

COMMIT;
