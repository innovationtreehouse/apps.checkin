BEGIN;

CREATE TYPE "ItemReferenceProposalStatus" AS ENUM ('pending', 'approved', 'rejected', 'superseded');
CREATE TYPE "ConversionChallengeStatus" AS ENUM ('pending', 'accepted', 'rejected');
CREATE TYPE "ProvisionalItemStatus" AS ENUM ('pending', 'approved', 'rejected', 'mapped_to_existing');

ALTER TABLE "item_reference_proposals" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "item_reference_proposals" ALTER COLUMN "status" TYPE "ItemReferenceProposalStatus" USING "status"::"ItemReferenceProposalStatus";
ALTER TABLE "item_reference_proposals" ALTER COLUMN "status" SET DEFAULT 'pending';

ALTER TABLE "conversion_challenges" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "conversion_challenges" ALTER COLUMN "status" TYPE "ConversionChallengeStatus" USING "status"::"ConversionChallengeStatus";
ALTER TABLE "conversion_challenges" ALTER COLUMN "status" SET DEFAULT 'pending';

ALTER TABLE "provisional_items" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "provisional_items" ALTER COLUMN "status" TYPE "ProvisionalItemStatus" USING "status"::"ProvisionalItemStatus";
ALTER TABLE "provisional_items" ALTER COLUMN "status" SET DEFAULT 'pending';

COMMIT;
