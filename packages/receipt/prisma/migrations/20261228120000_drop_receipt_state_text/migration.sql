-- Drops the unused text state column; `stage` holds a receipt's state. Postgres drops its CHECK (receipt_details_state_check) and its index (receipt_details_org_id_state_idx) with it.
BEGIN;

ALTER TABLE "receipt_details" DROP COLUMN "state";

COMMIT;
