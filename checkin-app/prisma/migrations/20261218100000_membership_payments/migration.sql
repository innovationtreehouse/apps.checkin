BEGIN;

CREATE TYPE "MembershipPaymentKind" AS ENUM ('STORE_ORDER', 'BOARD_GRANT', 'PLAN_CERTIFIED');
CREATE TYPE "RefundSource" AS ENUM ('BOARD', 'PAYMENT_EXCEPTION', 'STORE', 'UNKNOWN');
CREATE TYPE "MembershipPaymentState" AS ENUM ('PAID', 'REFUNDED');
CREATE TYPE "PaymentPlanRequestOutcome" AS ENUM ('APPROVED', 'REFUSED', 'WITHDRAWN');
CREATE TYPE "PaymentPlanRequestState" AS ENUM ('REQUESTED', 'APPROVED', 'REFUSED', 'WITHDRAWN');

CREATE TABLE "PaymentPlanRequest" (
    "id" SERIAL NOT NULL,
    "processId" INTEGER NOT NULL,
    "kind" "ScholarshipRequestKind",
    "year" INTEGER NOT NULL,
    "requestedById" INTEGER,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "outcome" "PaymentPlanRequestOutcome",
    "decidedById" INTEGER,
    "decidedAt" TIMESTAMP(3),
    "reason" TEXT,
    "state" "PaymentPlanRequestState" GENERATED ALWAYS AS (
        CASE
            WHEN "outcome" IS NULL THEN 'REQUESTED'::"PaymentPlanRequestState"
            WHEN "outcome" = 'APPROVED'::"PaymentPlanRequestOutcome" THEN 'APPROVED'::"PaymentPlanRequestState"
            WHEN "outcome" = 'REFUSED'::"PaymentPlanRequestOutcome" THEN 'REFUSED'::"PaymentPlanRequestState"
            ELSE 'WITHDRAWN'::"PaymentPlanRequestState"
        END
    ) STORED NOT NULL,

    CONSTRAINT "PaymentPlanRequest_pkey" PRIMARY KEY ("id")
);

-- A refund is recorded when its source is set; a refund from before refunds were
-- dated has the source UNKNOWN and no time.
CREATE TABLE "MembershipPayment" (
    "id" SERIAL NOT NULL,
    "processId" INTEGER NOT NULL,
    "kind" "MembershipPaymentKind" NOT NULL,
    "shopifyOrderId" TEXT,
    "membershipYear" INTEGER,
    "recordedAt" TIMESTAMP(3),
    "recordedById" INTEGER,
    "certificationNote" TEXT,
    "planRequestId" INTEGER,
    "paying" BOOLEAN NOT NULL,
    "refundOwedAt" TIMESTAMP(3),
    "refundedAt" TIMESTAMP(3),
    "refundedById" INTEGER,
    "refundSource" "RefundSource",
    "refundReason" TEXT,
    "state" "MembershipPaymentState" GENERATED ALWAYS AS (
        CASE
            WHEN "refundSource" IS NOT NULL THEN 'REFUNDED'::"MembershipPaymentState"
            ELSE 'PAID'::"MembershipPaymentState"
        END
    ) STORED NOT NULL,

    CONSTRAINT "MembershipPayment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PaymentPlanRequest_processId_idx" ON "PaymentPlanRequest"("processId");
CREATE INDEX "MembershipPayment_processId_idx" ON "MembershipPayment"("processId");
CREATE INDEX "MembershipPayment_shopifyOrderId_idx" ON "MembershipPayment"("shopifyOrderId");
CREATE INDEX "MembershipPayment_planRequestId_idx" ON "MembershipPayment"("planRequestId");

-- RESTRICT on applications and requests: neither is ever deleted. SET NULL on people:
-- code still serving deletes a merged-away person without moving these rows.
ALTER TABLE "PaymentPlanRequest" ADD CONSTRAINT "PaymentPlanRequest_processId_fkey"
    FOREIGN KEY ("processId") REFERENCES "OrgMembershipProcess"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentPlanRequest" ADD CONSTRAINT "PaymentPlanRequest_requestedById_fkey"
    FOREIGN KEY ("requestedById") REFERENCES "Person"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PaymentPlanRequest" ADD CONSTRAINT "PaymentPlanRequest_decidedById_fkey"
    FOREIGN KEY ("decidedById") REFERENCES "Person"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "MembershipPayment" ADD CONSTRAINT "MembershipPayment_processId_fkey"
    FOREIGN KEY ("processId") REFERENCES "OrgMembershipProcess"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MembershipPayment" ADD CONSTRAINT "MembershipPayment_planRequestId_fkey"
    FOREIGN KEY ("planRequestId") REFERENCES "PaymentPlanRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MembershipPayment" ADD CONSTRAINT "MembershipPayment_recordedById_fkey"
    FOREIGN KEY ("recordedById") REFERENCES "Person"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "MembershipPayment" ADD CONSTRAINT "MembershipPayment_refundedById_fkey"
    FOREIGN KEY ("refundedById") REFERENCES "Person"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- >>> PAYMENT BACKFILL START
-- Audit actors and the application's certifier have no foreign key, and a merge deletes the
-- merged-away person without moving them: a person id is copied only while its row exists.

-- Every settle that recorded money on an application. An order without the membership
-- item settled nothing. A manual settle's row also names who recorded it, the year and the note.
CREATE TEMP TABLE settle_audit ON COMMIT DROP AS
SELECT "id", "affectedEntityId" AS process_id,
       CASE WHEN "newData" ->> 'via' = 'payment' THEN 'STORE_ORDER'
            WHEN "newData" ? 'grantedYear' THEN 'BOARD_GRANT'
            ELSE 'PLAN_CERTIFIED' END AS kind,
       (SELECT pr."id" FROM "Person" pr WHERE pr."id" = "AuditLog"."actorId") AS actor_id,
       ("newData" ->> 'appliesToYear')::integer AS year,
       "newData" ->> 'certificationNote' AS note
FROM "AuditLog"
WHERE "tableName" = 'OrgMembershipProcess'
  AND "newData" ->> 'via' IN ('payment', 'manual')
  AND NOT "newData" ? 'noMembershipItem';
CREATE INDEX ON settle_audit (process_id, "id");

-- Every recorded refund, who recorded it, and the settle before it, which made the payment
-- it refunded. With no settle audit row, an order id makes it a store payment.
CREATE TEMP TABLE refund_audit ON COMMIT DROP AS
SELECT a."id", a."timestamp", a."affectedEntityId" AS process_id,
       a."oldData" ->> 'shopifyOrderId' AS order_id,
       ((a."oldData" ->> 'paidAt')::timestamptz AT TIME ZONE 'UTC')::timestamp(3) AS paid_at,
       (SELECT pr."id" FROM "Person" pr WHERE pr."id" = a."actorId") AS actor_id,
       CASE WHEN a."actorSystem" = 'webhook:shopify-refund' THEN 'STORE' ELSE 'BOARD' END AS source,
       a."newData" ->> 'reason' AS reason,
       COALESCE(s.kind, CASE WHEN a."oldData" ->> 'shopifyOrderId' IS NULL THEN 'PLAN_CERTIFIED' ELSE 'STORE_ORDER' END) AS kind,
       s.actor_id AS settled_by, s.year AS settled_year, s.note AS settled_note
FROM "AuditLog" a
LEFT JOIN LATERAL (
    SELECT s.kind, s.actor_id, s.year, s.note FROM settle_audit s
    WHERE s.process_id = a."affectedEntityId" AND s."id" < a."id"
    ORDER BY s."id" DESC LIMIT 1
) s ON true
WHERE a."tableName" = 'OrgMembershipProcess' AND a."newData" ->> 'refundRecorded' = 'true';
CREATE INDEX ON refund_audit (order_id);

-- The current slot: each paid application's paying row. Its kind is its last settle's;
-- with no settle audit row, an order id makes it a store payment.
INSERT INTO "MembershipPayment" (
    "processId", "kind", "shopifyOrderId", "membershipYear", "recordedAt", "recordedById",
    "certificationNote", "paying", "refundOwedAt"
)
SELECT p."id", k.kind::"MembershipPaymentKind",
       CASE WHEN k.kind = 'STORE_ORDER' THEN p."shopifyOrderId" END,
       p."appliesToYear", p."paidAt",
       CASE WHEN k.kind <> 'STORE_ORDER' THEN (SELECT pr."id" FROM "Person" pr WHERE pr."id" = p."certifiedById") END,
       CASE WHEN k.kind <> 'STORE_ORDER' THEN p."certificationNote" END,
       true, p."refundOwedAt"
FROM "OrgMembershipProcess" p
CROSS JOIN LATERAL (
    SELECT COALESCE(
        (SELECT s.kind FROM settle_audit s WHERE s.process_id = p."id" ORDER BY s."id" DESC LIMIT 1),
        CASE WHEN p."shopifyOrderId" IS NOT NULL THEN 'STORE_ORDER' ELSE 'PLAN_CERTIFIED' END
    ) AS kind
) k
WHERE p."kind" IN ('INITIAL', 'RENEWAL') AND p."paidAt" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "MembershipPayment" m
                  WHERE m."processId" = p."id" AND m."paying" AND m."recordedAt" = p."paidAt");

-- Each store order's earliest recorded refund.
CREATE TEMP TABLE order_refund ON COMMIT DROP AS
SELECT DISTINCT ON (order_id) *
FROM refund_audit
WHERE kind = 'STORE_ORDER' AND order_id IS NOT NULL
ORDER BY order_id, "id";

-- A row whose order a refund names is refunded, including an order recorded again after its refund.
UPDATE "MembershipPayment" m
SET "refundedAt" = r."timestamp", "refundedById" = r.actor_id,
    "refundSource" = r.source::"RefundSource", "refundReason" = r.reason
FROM order_refund r
WHERE m."shopifyOrderId" = r.order_id AND m."refundSource" IS NULL;

-- A refunded store order with no row yet.
INSERT INTO "MembershipPayment" (
    "processId", "kind", "shopifyOrderId", "recordedAt", "paying",
    "refundedAt", "refundedById", "refundSource", "refundReason"
)
SELECT r.process_id, 'STORE_ORDER', r.order_id, r.paid_at, true,
       r."timestamp", r.actor_id, r.source::"RefundSource", r.reason
FROM order_refund r
WHERE EXISTS (SELECT 1 FROM "OrgMembershipProcess" p WHERE p."id" = r.process_id)
  AND NOT EXISTS (SELECT 1 FROM "MembershipPayment" m WHERE m."shopifyOrderId" = r.order_id);

-- A refunded board grant or certified payment, or a refunded store payment that named no order.
-- A manual payment's recorder, year and note come from its settle's audit row.
INSERT INTO "MembershipPayment" (
    "processId", "kind", "membershipYear", "recordedAt", "recordedById", "certificationNote", "paying",
    "refundedAt", "refundedById", "refundSource", "refundReason"
)
SELECT r.process_id, r.kind::"MembershipPaymentKind",
       CASE WHEN r.kind <> 'STORE_ORDER' THEN r.settled_year END, r.paid_at,
       CASE WHEN r.kind <> 'STORE_ORDER' THEN r.settled_by END,
       CASE WHEN r.kind <> 'STORE_ORDER' THEN r.settled_note END, true,
       r."timestamp", r.actor_id, r.source::"RefundSource", r.reason
FROM refund_audit r
WHERE (r.kind <> 'STORE_ORDER' OR r.order_id IS NULL)
  AND EXISTS (SELECT 1 FROM "OrgMembershipProcess" p WHERE p."id" = r.process_id)
  AND NOT EXISTS (SELECT 1 FROM "MembershipPayment" m
                  WHERE m."processId" = r.process_id AND m."shopifyOrderId" IS NULL
                    AND m."refundSource" IS NOT NULL AND m."recordedAt" IS NOT DISTINCT FROM r.paid_at)
ORDER BY r."id";

-- An order id left on an application, or named by a manual payment's refund, with no
-- row yet: a refund nobody dated, so the order is never recorded again.
INSERT INTO "MembershipPayment" ("processId", "kind", "shopifyOrderId", "paying", "refundSource")
SELECT DISTINCT ON (l.order_id) l.process_id, 'STORE_ORDER', l.order_id, true, 'UNKNOWN'
FROM (
    SELECT p."id" AS process_id, p."shopifyOrderId" AS order_id, 0 AS preference
    FROM "OrgMembershipProcess" p WHERE p."shopifyOrderId" IS NOT NULL
    UNION ALL
    SELECT r.process_id, r.order_id, 1 FROM refund_audit r
    WHERE r.order_id IS NOT NULL AND EXISTS (SELECT 1 FROM "OrgMembershipProcess" p WHERE p."id" = r.process_id)
) l
WHERE NOT EXISTS (SELECT 1 FROM "MembershipPayment" m WHERE m."shopifyOrderId" = l.order_id)
ORDER BY l.order_id, l.preference, l.process_id;

-- Each unresolved duplicate payment: a non-paying row; its exception stays what the Board acts on.
INSERT INTO "MembershipPayment" ("processId", "kind", "shopifyOrderId", "recordedAt", "paying")
SELECT DISTINCT ON (e."shopifyOrderId") e."processId", 'STORE_ORDER', e."shopifyOrderId", e."detectedAt", false
FROM "PaymentException" e
JOIN "OrgMembershipProcess" p ON p."id" = e."processId"
WHERE e."kind" = 'DUPLICATE_MEMBERSHIP_PAYMENT' AND e."status" IN ('OPEN', 'ACKNOWLEDGED')
  AND e."shopifyOrderId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "MembershipPayment" m WHERE m."shopifyOrderId" = e."shopifyOrderId")
ORDER BY e."shopifyOrderId", e."id";

-- An open request, for its stored year or else its application's. Who asked was never
-- recorded; it was asked at or after the application reached the payment step.
INSERT INTO "PaymentPlanRequest" ("processId", "kind", "year", "requestedAt")
SELECT p."id", p."scholarshipRequestKind", COALESCE(p."paymentPlanYear", p."membershipYear"),
       COALESCE(p."stageEnteredAt", p."createdAt")
FROM "OrgMembershipProcess" p
WHERE p."kind" IN ('INITIAL', 'RENEWAL') AND p."isPaymentPlanRequested"
  AND NOT EXISTS (SELECT 1 FROM "PaymentPlanRequest" q WHERE q."processId" = p."id" AND q."outcome" IS NULL);

-- Each decision an audit row records. An approval is its application's settle, and its
-- row carries the year it certified and the decider's note.
CREATE TEMP TABLE plan_decision ON COMMIT DROP AS
SELECT a."id", a."timestamp", a."affectedEntityId" AS process_id,
       (SELECT pr."id" FROM "Person" pr WHERE pr."id" = a."actorId") AS actor_id,
       CASE WHEN a."newData" ->> 'paymentPlanApproved' = 'true' THEN 'APPROVED' ELSE 'REFUSED' END AS outcome,
       (a."newData" ->> 'appliesToYear')::integer AS year,
       a."newData" ->> 'certificationNote' AS reason
FROM "AuditLog" a
WHERE a."tableName" = 'OrgMembershipProcess'
  AND (a."newData" ->> 'paymentPlanApproved' = 'true' OR a."newData" ->> 'paymentPlanDenied' = 'true');

INSERT INTO "PaymentPlanRequest" ("processId", "year", "requestedAt", "outcome", "decidedById", "decidedAt", "reason")
SELECT d.process_id, COALESCE(d.year, p."membershipYear"),
       COALESCE((SELECT e."timestamp" FROM "AuditLog" e
                 WHERE e."tableName" = 'OrgMembershipProcess' AND e."affectedEntityId" = d.process_id
                   AND e."newData" ->> 'status' = 'PENDING_PAYMENT' AND e."id" < d."id"
                 ORDER BY e."id" DESC LIMIT 1), d."timestamp"),
       d.outcome::"PaymentPlanRequestOutcome", d.actor_id, d."timestamp", d.reason
FROM plan_decision d
JOIN "OrgMembershipProcess" p ON p."id" = d.process_id
WHERE p."kind" IN ('INITIAL', 'RENEWAL')
  AND NOT EXISTS (SELECT 1 FROM "PaymentPlanRequest" q
                  WHERE q."processId" = d.process_id AND q."outcome" = d.outcome::"PaymentPlanRequestOutcome"
                    AND q."decidedAt" = d."timestamp")
ORDER BY d."id";

-- An approval known only from the application's columns: a certified payment on an
-- application whose request flag is cleared and whose year or kind a request stamped.
INSERT INTO "PaymentPlanRequest" ("processId", "year", "requestedAt", "outcome", "decidedById", "decidedAt")
SELECT p."id", COALESCE(p."paymentPlanYear", p."membershipYear"), COALESCE(p."paidAt", p."createdAt"),
       'APPROVED', (SELECT pr."id" FROM "Person" pr WHERE pr."id" = p."certifiedById"), p."paidAt"
FROM "OrgMembershipProcess" p
WHERE p."kind" IN ('INITIAL', 'RENEWAL')
  AND p."certifiedById" IS NOT NULL AND NOT p."isPaymentPlanRequested"
  AND (p."paymentPlanYear" IS NOT NULL OR p."scholarshipRequestKind" IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM plan_decision d WHERE d.process_id = p."id")
  AND NOT EXISTS (SELECT 1 FROM "PaymentPlanRequest" q WHERE q."processId" = p."id" AND q."outcome" = 'APPROVED');

-- An approval pays through its application's paying row while it is the last settle and
-- the application is still paid.
UPDATE "MembershipPayment" m
SET "planRequestId" = q."id"
FROM "PaymentPlanRequest" q
JOIN "OrgMembershipProcess" p ON p."id" = q."processId"
WHERE q."outcome" = 'APPROVED'
  AND m."processId" = p."id" AND m."paying" AND m."refundSource" IS NULL AND m."recordedAt" = p."paidAt"
  AND m."kind" = 'PLAN_CERTIFIED' AND m."planRequestId" IS NULL
  AND (
      EXISTS (SELECT 1 FROM plan_decision d
              WHERE d.process_id = p."id" AND d.outcome = 'APPROVED' AND d."timestamp" = q."decidedAt"
                AND d."id" = (SELECT max(s."id") FROM settle_audit s WHERE s.process_id = p."id"))
      OR (NOT EXISTS (SELECT 1 FROM plan_decision d WHERE d.process_id = p."id")
          AND q."decidedAt" IS NOT DISTINCT FROM p."paidAt")
  );

-- >>> PAYMENT BACKFILL END

COMMIT;
