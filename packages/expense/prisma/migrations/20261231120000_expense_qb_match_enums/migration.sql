BEGIN;

CREATE TYPE "ExpenseQbMatchState" AS ENUM ('UNMATCHED', 'POSTING', 'POST_FAILED', 'NEEDS_FINANCE', 'UNBOOKED', 'AMBIGUOUS', 'CREATED', 'MATCHED', 'SKIPPED', 'NOT_TEST_DATA', 'TEST_DATA_REFUSED');
CREATE TYPE "ExpenseQbTxnEntity" AS ENUM ('Bill', 'Purchase');

ALTER TABLE "expenses" ALTER COLUMN "qb_match_state" DROP DEFAULT;
ALTER TABLE "expenses"
  ALTER COLUMN "qb_match_state" TYPE "ExpenseQbMatchState" USING "qb_match_state"::"ExpenseQbMatchState",
  ALTER COLUMN "qb_txn_entity" TYPE "ExpenseQbTxnEntity" USING "qb_txn_entity"::"ExpenseQbTxnEntity";
ALTER TABLE "expenses" ALTER COLUMN "qb_match_state" SET DEFAULT 'UNMATCHED';

ALTER TABLE "expense_line_items" ALTER COLUMN "qb_match_state" DROP DEFAULT;
ALTER TABLE "expense_line_items"
  ALTER COLUMN "qb_match_state" TYPE "ExpenseQbMatchState" USING "qb_match_state"::"ExpenseQbMatchState",
  ALTER COLUMN "qb_txn_entity" TYPE "ExpenseQbTxnEntity" USING "qb_txn_entity"::"ExpenseQbTxnEntity";
ALTER TABLE "expense_line_items" ALTER COLUMN "qb_match_state" SET DEFAULT 'UNMATCHED';

ALTER TABLE "qb_match_exclusion" ALTER COLUMN "qb_txn_entity" TYPE "ExpenseQbTxnEntity" USING "qb_txn_entity"::"ExpenseQbTxnEntity";

ALTER TABLE "qb_claim" ALTER COLUMN "qb_txn_entity" TYPE "ExpenseQbTxnEntity" USING "qb_txn_entity"::"ExpenseQbTxnEntity";

COMMIT;
