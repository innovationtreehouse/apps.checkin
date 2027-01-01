-- Drops the unused text state column; `stage` holds an expense's state. Postgres drops its CHECK (expenses_state_check) and its index (expenses_org_id_state_submitted_at_idx) with it.
BEGIN;

ALTER TABLE "expenses" DROP COLUMN "state";

COMMIT;
