BEGIN;

CREATE TYPE "DisbursementState" AS ENUM ('awaiting_ownership', 'on_hold', 'completed');

-- First, because its lock waits out every cycle in flight, so the backfill below sees what each one committed.
ALTER TABLE "disbursement_snapshots" ALTER COLUMN "state" TYPE "DisbursementState" USING "state"::"DisbursementState";

-- One status row for every disbursement without one. The previous release parses "context" as JSON.
INSERT INTO "disbursement_snapshots" ("org_id", "disbursement_id", "state", "context", "updated_at")
SELECT "org_id", "disbursement_id", 'completed'::"DisbursementState", json_build_object('orgId', "org_id", 'disbursementId', "disbursement_id")::text, "created_at"
FROM "disbursement_events"
ON CONFLICT ("org_id", "disbursement_id") DO NOTHING;

INSERT INTO "disbursement_snapshots" ("org_id", "disbursement_id", "state", "context", "updated_at")
SELECT "org_id", "disbursement_id", 'awaiting_ownership'::"DisbursementState", json_build_object('orgId', "org_id", 'disbursementId', "disbursement_id")::text, CURRENT_TIMESTAMP
FROM "transactions"
WHERE "disbursement_id" IS NOT NULL
GROUP BY "org_id", "disbursement_id"
ON CONFLICT ("org_id", "disbursement_id") DO NOTHING;

COMMIT;
