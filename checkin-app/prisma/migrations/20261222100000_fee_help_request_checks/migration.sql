-- feeHelpRequest agrees with the row's status and hold, on every write. The System Status
-- lifecycle page lists every row these would refuse after the backfill (I1, I2, I3).
BEGIN;

-- Taken first, so the backfill's row locks never wait on a writer that waits on them.
LOCK TABLE "ProgramParticipant" IN ACCESS EXCLUSIVE MODE;

-- >>> BACKFILL START
UPDATE "ProgramParticipant" SET "feeHelpRequest" = CASE
  WHEN "status" <> 'PENDING' THEN 'NONE'
  WHEN "isPaymentPlanRequested" THEN 'OPEN'
  WHEN "feeHelpRequest" = 'DENIED' THEN 'DENIED'
  WHEN "paymentPlanDeniedAt" IS NOT NULL THEN 'DENIED'
  ELSE 'NONE'
END::"FeeHelpRequest";
-- >>> BACKFILL END

-- An ask exists only on a place awaiting payment.
ALTER TABLE "ProgramParticipant" ADD CONSTRAINT "participant_fee_help_only_pending"
  CHECK ("feeHelpRequest" = 'NONE' OR "status" = 'PENDING');

-- A hold is taken only by an ask, on a place awaiting payment.
ALTER TABLE "ProgramParticipant" ADD CONSTRAINT "participant_hold_needs_fee_help"
  CHECK ("inventoryHeldAt" IS NULL OR ("status" = 'PENDING' AND "feeHelpRequest" <> 'NONE'));

COMMIT;
