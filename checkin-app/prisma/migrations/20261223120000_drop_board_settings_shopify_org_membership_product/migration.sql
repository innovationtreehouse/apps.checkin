BEGIN;

ALTER TABLE "BoardSettings" DROP COLUMN "shopifyOrgMembershipProductId";

COMMIT;
