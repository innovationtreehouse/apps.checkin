-- Three unique guards on the payment and plan-request rows: one payment row per store
-- order, one unrefunded paying row per application, and one open plan request per
-- application. The nightly drift report's classes payment-order-on-two-rows,
-- payment-two-paying-rows and payment-plan-request list every row these would refuse.
-- Built in one transaction with the check before them: both tables hold one row per
-- payment or request, so the builds' write lock is brief.
BEGIN;

-- Refuses to go on while any row breaks a guard, naming the drift class that lists it.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM "MembershipPayment" WHERE "shopifyOrderId" IS NOT NULL GROUP BY "shopifyOrderId" HAVING count(*) > 1) THEN
        RAISE EXCEPTION 'A store order is held by more than one payment row: settle the drift report''s payment-order-on-two-rows lines first.';
    END IF;
    IF EXISTS (SELECT 1 FROM "MembershipPayment" WHERE paying AND "refundSource" IS NULL GROUP BY "processId" HAVING count(*) > 1) THEN
        RAISE EXCEPTION 'An application holds more than one unrefunded paying row: settle the drift report''s payment-two-paying-rows lines first.';
    END IF;
    IF EXISTS (SELECT 1 FROM "PaymentPlanRequest" WHERE outcome IS NULL GROUP BY "processId" HAVING count(*) > 1) THEN
        RAISE EXCEPTION 'An application holds more than one open plan request: settle the drift report''s payment-plan-request lines first.';
    END IF;
END $$;

DROP INDEX "MembershipPayment_shopifyOrderId_idx";
CREATE UNIQUE INDEX "MembershipPayment_shopifyOrderId_key" ON "MembershipPayment"("shopifyOrderId");

CREATE UNIQUE INDEX "MembershipPayment_one_unrefunded_paying" ON "MembershipPayment"("processId")
    WHERE paying AND "refundSource" IS NULL;

CREATE UNIQUE INDEX "PaymentPlanRequest_one_open" ON "PaymentPlanRequest"("processId")
    WHERE outcome IS NULL;

COMMIT;
