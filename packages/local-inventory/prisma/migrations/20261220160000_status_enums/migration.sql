BEGIN;

CREATE TYPE "InventoryProvisionalItemStatus" AS ENUM ('pending', 'approved', 'rejected', 'mapped_to_existing');
CREATE TYPE "InventoryMergeConflictStatus" AS ENUM ('pending', 'resolved');
CREATE TYPE "InventoryReceivedOrgEventStatus" AS ENUM ('pending', 'processed', 'failed');
CREATE TYPE "ReceivedInventoryDeltaStatus" AS ENUM ('applied', 'failed');

ALTER TABLE "provisional_items" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "provisional_items" ALTER COLUMN "status" TYPE "InventoryProvisionalItemStatus" USING "status"::"InventoryProvisionalItemStatus";
ALTER TABLE "provisional_items" ALTER COLUMN "status" SET DEFAULT 'pending';

ALTER TABLE "inventory_merge_conflicts" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "inventory_merge_conflicts" ALTER COLUMN "status" TYPE "InventoryMergeConflictStatus" USING "status"::"InventoryMergeConflictStatus";
ALTER TABLE "inventory_merge_conflicts" ALTER COLUMN "status" SET DEFAULT 'pending';

ALTER TABLE "received_org_events" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "received_org_events" ALTER COLUMN "status" TYPE "InventoryReceivedOrgEventStatus" USING "status"::"InventoryReceivedOrgEventStatus";
ALTER TABLE "received_org_events" ALTER COLUMN "status" SET DEFAULT 'pending';

ALTER TABLE "received_inventory_deltas" ALTER COLUMN "status" TYPE "ReceivedInventoryDeltaStatus" USING "status"::"ReceivedInventoryDeltaStatus";

COMMIT;
