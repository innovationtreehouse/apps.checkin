BEGIN;

CREATE TYPE "DisbursementHoldStatus" AS ENUM ('PENDING', 'RELEASED', 'RESOLVED');

ALTER TABLE "disbursement_holds" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "disbursement_holds" ALTER COLUMN "status" TYPE "DisbursementHoldStatus" USING "status"::"DisbursementHoldStatus";
ALTER TABLE "disbursement_holds" ALTER COLUMN "status" SET DEFAULT 'PENDING';

COMMIT;
