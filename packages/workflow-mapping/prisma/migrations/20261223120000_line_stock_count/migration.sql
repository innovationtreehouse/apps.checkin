BEGIN;

-- The stock count a manager chose for a line, in place of quantity times factor.
ALTER TABLE "received_receipt_line_statuses" ADD COLUMN "stock_count" INTEGER;

COMMIT;
