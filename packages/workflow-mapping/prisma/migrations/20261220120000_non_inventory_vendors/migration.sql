BEGIN;

-- Vendors whose receipts skip receiving, every line non-inventory.
CREATE TABLE "non_inventory_vendors" (
    "id" SERIAL NOT NULL,
    "org_id" TEXT NOT NULL,
    "vendor_name" TEXT NOT NULL,
    "vendor_key" TEXT NOT NULL,
    "added_by_user_id" INTEGER NOT NULL,
    "added_by_name" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "non_inventory_vendors_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "non_inventory_vendors_org_id_vendor_key_key" ON "non_inventory_vendors"("org_id", "vendor_key");

COMMIT;
