BEGIN;

-- A part-unit receipt quantity, which the integer raw_quantity can't hold, and the count a person chose.
ALTER TABLE "inventory_log" ADD COLUMN "receipt_quantity" DOUBLE PRECISION,
ADD COLUMN "stock_count" INTEGER;

-- The receipt's own quantity and factor when the queued line holds its stock units instead.
ALTER TABLE "receive_queue" ADD COLUMN "receipt_factor" INTEGER,
ADD COLUMN "receipt_quantity" DOUBLE PRECISION,
ADD COLUMN "stock_count" INTEGER;

COMMIT;
