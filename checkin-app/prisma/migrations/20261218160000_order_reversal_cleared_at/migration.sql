BEGIN;

-- Set when the Board records an order's dispute as won. Nullable: code still serving the deploy drain writes none.
ALTER TABLE "OrderReversal" ADD COLUMN "clearedAt" TIMESTAMP(3);

COMMIT;
