BEGIN;

CREATE TYPE "FeeHelpRequest" AS ENUM ('NONE', 'OPEN', 'DENIED');

ALTER TABLE "ProgramParticipant" ADD COLUMN "feeHelpRequest" "FeeHelpRequest" NOT NULL DEFAULT 'NONE';

-- Idempotent: a later migration reruns it to correct rows the previous code left stale.
-- >>> BACKFILL START
UPDATE "ProgramParticipant" SET "feeHelpRequest" = CASE
  WHEN "status" <> 'PENDING' THEN 'NONE'
  WHEN "isPaymentPlanRequested" THEN 'OPEN'
  WHEN "feeHelpRequest" = 'DENIED' THEN 'DENIED'
  WHEN "paymentPlanDeniedAt" IS NOT NULL THEN 'DENIED'
  ELSE 'NONE'
END::"FeeHelpRequest";
-- >>> BACKFILL END

COMMIT;
