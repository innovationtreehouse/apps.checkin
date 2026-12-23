BEGIN;

CREATE TYPE "LineItemOwnerApprovalStatus" AS ENUM ('pending', 'approved', 'exception_raised', 'finance_assigned', 'rejected');
CREATE TYPE "ExpenseHoldStatus" AS ENUM ('PENDING', 'RESOLVED');
CREATE TYPE "ProvisionalItemMapStatus" AS ENUM ('pending', 'approved', 'rejected', 'mapped_to_existing');
CREATE TYPE "ReceivedExpensePayloadStatus" AS ENUM ('received', 'applied', 'failed');
CREATE TYPE "ExpenseReceivedOrgEventStatus" AS ENUM ('pending', 'processed', 'failed');
CREATE TYPE "CapitalAssetStatus" AS ENUM ('tracked');

ALTER TABLE "line_item_owner_approvals" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "line_item_owner_approvals" ALTER COLUMN "status" TYPE "LineItemOwnerApprovalStatus" USING "status"::"LineItemOwnerApprovalStatus";
ALTER TABLE "line_item_owner_approvals" ALTER COLUMN "status" SET DEFAULT 'pending';

ALTER TABLE "expense_holds" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "expense_holds" ALTER COLUMN "status" TYPE "ExpenseHoldStatus" USING "status"::"ExpenseHoldStatus";
ALTER TABLE "expense_holds" ALTER COLUMN "status" SET DEFAULT 'PENDING';

ALTER TABLE "provisional_item_maps" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "provisional_item_maps" ALTER COLUMN "status" TYPE "ProvisionalItemMapStatus" USING "status"::"ProvisionalItemMapStatus";
ALTER TABLE "provisional_item_maps" ALTER COLUMN "status" SET DEFAULT 'pending';

ALTER TABLE "received_expense_payloads" ALTER COLUMN "status" TYPE "ReceivedExpensePayloadStatus" USING "status"::"ReceivedExpensePayloadStatus";

ALTER TABLE "received_org_events" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "received_org_events" ALTER COLUMN "status" TYPE "ExpenseReceivedOrgEventStatus" USING "status"::"ExpenseReceivedOrgEventStatus";
ALTER TABLE "received_org_events" ALTER COLUMN "status" SET DEFAULT 'pending';

ALTER TABLE "capital_assets" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "capital_assets" ALTER COLUMN "status" TYPE "CapitalAssetStatus" USING "status"::"CapitalAssetStatus";
ALTER TABLE "capital_assets" ALTER COLUMN "status" SET DEFAULT 'tracked';

COMMIT;
