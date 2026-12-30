BEGIN;

-- CreateEnum
CREATE TYPE "AgeToCome" AS ENUM ('ADULT', 'CHILD');

-- AlterTable
ALTER TABLE "Person" ADD COLUMN "ageToCome" "AgeToCome";

COMMIT;
