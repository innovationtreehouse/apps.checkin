-- The expense stage column names only the expense machine's states, and an enum copy of it starts beside it.
BEGIN;

DO $$
DECLARE
  bad INTEGER;
BEGIN
  SELECT COUNT(*) INTO bad FROM "expenses"
  WHERE "state" NOT IN ('pending', 'assign_ownership', 'owner_approval', 'capital_review', 'set_depreciation_cycle',
                        'qb_pending', 'qb_on_hold', 'qb_error', 'qb_complete', 'qb_skipped', 'rejected');
  IF bad > 0 THEN
    RAISE EXCEPTION 'expense_state_check: % expenses rows hold a state the expense machine does not name', bad;
  END IF;
END $$;

ALTER TABLE "expenses" ADD CONSTRAINT "expenses_state_check"
  CHECK ("state" IN ('pending', 'assign_ownership', 'owner_approval', 'capital_review', 'set_depreciation_cycle',
                     'qb_pending', 'qb_on_hold', 'qb_error', 'qb_complete', 'qb_skipped', 'rejected'));

CREATE TYPE "expense_state" AS ENUM ('pending', 'assign_ownership', 'owner_approval', 'capital_review', 'set_depreciation_cycle',
                                     'qb_pending', 'qb_on_hold', 'qb_error', 'qb_complete', 'qb_skipped', 'rejected');

ALTER TABLE "expenses" ADD COLUMN "stage" "expense_state";

UPDATE "expenses" SET "stage" = "state"::"expense_state";

COMMIT;
