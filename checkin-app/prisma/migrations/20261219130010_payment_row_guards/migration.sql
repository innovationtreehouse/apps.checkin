-- no-transaction: CREATE INDEX CONCURRENTLY cannot run inside a transaction.
--
-- Three unique guards on the payment and plan-request rows: one payment row per store
-- order, one unrefunded paying row per application, and one open plan request per
-- application. The nightly drift report's classes payment-order-on-two-rows,
-- payment-two-paying-rows and payment-plan-request list every row these would refuse.
--
-- The previous migration refuses to run while any such row exists.
--
-- Retry-safe: each build is preceded by a drop of any index a killed build left behind,
-- since a failed CONCURRENTLY build leaves an invalid index that IF NOT EXISTS would keep.

DROP INDEX IF EXISTS "MembershipPayment_shopifyOrderId_key";
CREATE UNIQUE INDEX CONCURRENTLY "MembershipPayment_shopifyOrderId_key" ON "MembershipPayment"("shopifyOrderId");
DROP INDEX CONCURRENTLY IF EXISTS "MembershipPayment_shopifyOrderId_idx";

DROP INDEX IF EXISTS "MembershipPayment_one_unrefunded_paying";
CREATE UNIQUE INDEX CONCURRENTLY "MembershipPayment_one_unrefunded_paying" ON "MembershipPayment"("processId")
    WHERE paying AND "refundSource" IS NULL;

DROP INDEX IF EXISTS "PaymentPlanRequest_one_open";
CREATE UNIQUE INDEX CONCURRENTLY "PaymentPlanRequest_one_open" ON "PaymentPlanRequest"("processId")
    WHERE outcome IS NULL;
