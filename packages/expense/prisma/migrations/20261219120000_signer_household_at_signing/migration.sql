-- Each signer's household as it stood when they signed. An empty array marks a row signed before it was kept.
BEGIN;

ALTER TABLE "expense_line_signoffs" ADD COLUMN "signer_household" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "line_item_owner_approvals" ADD COLUMN "decided_by_household" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "expenses" ADD COLUMN "board_authorized_by_household" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];

COMMIT;
