-- Refuses to go on while any row breaks the next migration's unique guards, naming the
-- nightly drift report's class that lists those rows, so the index builds never start.
BEGIN;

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

COMMIT;
