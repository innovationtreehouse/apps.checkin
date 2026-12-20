BEGIN;

-- Set while a paid household application's order has a row in the reversal ledger.
-- Nullable: code still serving the deploy drain writes none.
ALTER TABLE "OrgMembershipProcess" ADD COLUMN "paymentReversedAt" TIMESTAMP(3);

-- >>> REVERSED BACKFILL START
UPDATE "OrgMembershipProcess" p
SET "paymentReversedAt" = r."recordedAt"
FROM "OrderReversal" r
WHERE r."shopifyOrderId" = p."shopifyOrderId"
  AND p."kind" IN ('INITIAL', 'RENEWAL')
  AND p."paidAt" IS NOT NULL
  AND p."paymentReversedAt" IS NULL;
-- >>> REVERSED BACKFILL END

COMMIT;
