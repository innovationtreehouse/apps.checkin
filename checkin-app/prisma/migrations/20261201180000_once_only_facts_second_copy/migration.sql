-- Copies the four once-only facts from their audit-log notes again, catching notes
-- that code without the fact tables wrote after the first copy ran. Code serving
-- now writes the fact tables itself. Additive only; same copy as the first run,
-- which keeps the earliest note per key and adds no rows on a second run.
BEGIN;

-- Reversals: notes whose shopifyOrderId is a JSON string, as the audit-log search matched.
INSERT INTO "OrderReversal" ("shopifyOrderId", "kind", "recordedAt")
SELECT DISTINCT ON ("newData"->>'shopifyOrderId') "newData"->>'shopifyOrderId', "newData"->>'kind', "timestamp"
FROM "AuditLog"
WHERE "tableName" = 'ShopifyOrderReversal'
  AND jsonb_typeof("newData"->'shopifyOrderId') = 'string'
ORDER BY "newData"->>'shopifyOrderId', "id"
ON CONFLICT DO NOTHING;

-- Restocks: the notes the audit-log reader parsed. One header per refund from its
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
-- secondaryAffectedEntity. A key without that suffix is one no search could match.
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
