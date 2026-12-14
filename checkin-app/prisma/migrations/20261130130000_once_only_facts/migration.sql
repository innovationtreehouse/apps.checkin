-- Four once-only finance facts get their own tables, keyed by the thing that must
-- happen once, and are filled from the audit-log notes the code reads today.
-- Additive only. Code still serving keeps reading and writing the audit log.
-- Each copy matches the same fields today's searches match, keeps the earliest
-- note per key, and can run again without adding rows.
BEGIN;

CREATE TABLE "OrderReversal" (
    "shopifyOrderId" TEXT NOT NULL,
    "kind" TEXT,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderReversal_pkey" PRIMARY KEY ("shopifyOrderId")
);

CREATE TABLE "RefundRestock" (
    "refundId" TEXT NOT NULL,
    "orderLegacyId" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RefundRestock_pkey" PRIMARY KEY ("refundId")
);

CREATE TABLE "RefundRestockLine" (
    "id" SERIAL NOT NULL,
    "refundId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "RefundRestockLine_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RefundRestockSettlement" (
    "refundId" TEXT NOT NULL,
    "programId" INTEGER NOT NULL,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RefundRestockSettlement_pkey" PRIMARY KEY ("refundId","programId")
);

CREATE TABLE "TestOrderStockReturn" (
    "orderLegacyId" TEXT NOT NULL,
    "programId" INTEGER NOT NULL,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TestOrderStockReturn_pkey" PRIMARY KEY ("orderLegacyId","programId")
);

CREATE INDEX "RefundRestock_orderLegacyId_idx" ON "RefundRestock"("orderLegacyId");

CREATE INDEX "RefundRestockLine_refundId_idx" ON "RefundRestockLine"("refundId");

ALTER TABLE "RefundRestockLine" ADD CONSTRAINT "RefundRestockLine_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "RefundRestock"("refundId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Reversals: notes whose shopifyOrderId is a JSON string, as isOrderReversed matches.
INSERT INTO "OrderReversal" ("shopifyOrderId", "kind", "recordedAt")
SELECT DISTINCT ON ("newData"->>'shopifyOrderId') "newData"->>'shopifyOrderId', "newData"->>'kind', "timestamp"
FROM "AuditLog"
WHERE "tableName" = 'ShopifyOrderReversal'
  AND jsonb_typeof("newData"->'shopifyOrderId') = 'string'
ORDER BY "newData"->>'shopifyOrderId', "id"
ON CONFLICT DO NOTHING;

-- Restocks: the notes claimRecordedRestocks parses. One header per refund from its
-- earliest note, and one line per note, only for headers this statement inserted.
WITH "copied" AS (
    INSERT INTO "RefundRestock" ("refundId", "orderLegacyId", "recordedAt")
    SELECT DISTINCT ON ("newData"->>'refundId') "newData"->>'refundId', "newData"->>'orderLegacyId', "timestamp"
    FROM "AuditLog"
    WHERE "tableName" = 'ShopifyRefundRestock'
      AND jsonb_typeof("newData"->'refundId') = 'string'
      AND jsonb_typeof("newData"->'orderLegacyId') = 'string'
      AND jsonb_typeof("newData"->'variantId') = 'string'
      AND jsonb_typeof("newData"->'quantity') = 'number'
    ORDER BY "newData"->>'refundId', "id"
    ON CONFLICT DO NOTHING
    RETURNING "refundId"
)
INSERT INTO "RefundRestockLine" ("refundId", "variantId", "quantity")
SELECT a."newData"->>'refundId', a."newData"->>'variantId', (a."newData"->>'quantity')::numeric::integer
FROM "AuditLog" a
JOIN "copied" c ON c."refundId" = a."newData"->>'refundId'
WHERE a."tableName" = 'ShopifyRefundRestock'
  AND jsonb_typeof(a."newData"->'orderLegacyId') = 'string'
  AND jsonb_typeof(a."newData"->'variantId') = 'string'
  AND jsonb_typeof(a."newData"->'quantity') = 'number'
ORDER BY a."id";

-- Refund settlements: key is "<refundId>:<programId>" with the program in
-- secondaryAffectedEntity. A key without that suffix is one no search can match.
INSERT INTO "RefundRestockSettlement" ("refundId", "programId", "claimedAt")
SELECT DISTINCT ON ("refundId", "programId") "refundId", "programId", "claimedAt"
FROM (
    SELECT left("newData"->>'key', length("newData"->>'key') - length(':' || "secondaryAffectedEntity"::text)) AS "refundId",
           "secondaryAffectedEntity" AS "programId",
           "timestamp" AS "claimedAt",
           "id"
    FROM "AuditLog"
    WHERE "tableName" = 'ShopifyRefundSettlement'
      AND "secondaryAffectedEntity" IS NOT NULL
      AND jsonb_typeof("newData"->'key') = 'string'
      AND right("newData"->>'key', length(':' || "secondaryAffectedEntity"::text)) = ':' || "secondaryAffectedEntity"::text
) s
ORDER BY "refundId", "programId", "id"
ON CONFLICT DO NOTHING;

-- Test-order returns: key is "test-order:<order>:<programId>", program as above.
INSERT INTO "TestOrderStockReturn" ("orderLegacyId", "programId", "claimedAt")
SELECT DISTINCT ON ("orderLegacyId", "programId") "orderLegacyId", "programId", "claimedAt"
FROM (
    SELECT substr("newData"->>'key', 12, length("newData"->>'key') - 11 - length(':' || "secondaryAffectedEntity"::text)) AS "orderLegacyId",
           "secondaryAffectedEntity" AS "programId",
           "timestamp" AS "claimedAt",
           "id"
    FROM "AuditLog"
    WHERE "tableName" = 'ShopifyTestOrderStock'
      AND "secondaryAffectedEntity" IS NOT NULL
      AND jsonb_typeof("newData"->'key') = 'string'
      AND left("newData"->>'key', 11) = 'test-order:'
      AND length("newData"->>'key') >= 11 + length(':' || "secondaryAffectedEntity"::text)
      AND right("newData"->>'key', length(':' || "secondaryAffectedEntity"::text)) = ':' || "secondaryAffectedEntity"::text
) s
ORDER BY "orderLegacyId", "programId", "id"
ON CONFLICT DO NOTHING;

COMMIT;
