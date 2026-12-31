BEGIN;

CREATE TYPE "InventoryProvisionalResolutionKind" AS ENUM ('approved', 'mapped_to_existing', 'rejected');

ALTER TABLE "provisional_resolutions" ALTER COLUMN "kind" TYPE "InventoryProvisionalResolutionKind" USING "kind"::"InventoryProvisionalResolutionKind";

COMMIT;
