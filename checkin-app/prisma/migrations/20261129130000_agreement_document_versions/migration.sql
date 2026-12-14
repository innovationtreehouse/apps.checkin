-- Agreement document versions expand stage (#1317): the adopted-version table, the
-- signature's fingerprint and source, and the household re-sign process kind.
-- Additive only; nothing reads or writes these yet.
BEGIN;
-- CreateEnum
CREATE TYPE "AgreementDocument" AS ENUM ('MEMBERSHIP', 'KEY_VOLUNTEER');

-- CreateEnum
CREATE TYPE "AgreementResignTiming" AS ENUM ('NEXT_RENEWAL', 'NOW');

-- CreateEnum
CREATE TYPE "AgreementSignatureSource" AS ENUM ('ZOHO', 'BOARD_RECORDED', 'GRANDFATHERED', 'MOCK');

-- AlterEnum
ALTER TYPE "OrgMembershipProcessKind" ADD VALUE 'MEMBERSHIP_RESIGN';

-- AlterTable
ALTER TABLE "OrgMembershipProcess" ADD COLUMN     "agreementSha256" TEXT,
ADD COLUMN     "signatureSource" "AgreementSignatureSource";

-- CreateTable
CREATE TABLE "AgreementDocumentVersion" (
    "id" SERIAL NOT NULL,
    "document" "AgreementDocument" NOT NULL,
    "version" INTEGER NOT NULL,
    "s3Key" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "byteSize" INTEGER NOT NULL,
    "pageCount" INTEGER NOT NULL,
    "minimumVersion" INTEGER NOT NULL,
    "resignTiming" "AgreementResignTiming",
    "adoptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "adoptedById" INTEGER NOT NULL,
    "note" TEXT,

    CONSTRAINT "AgreementDocumentVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgreementDocumentVersion_adoptedById_idx" ON "AgreementDocumentVersion"("adoptedById");

-- CreateIndex
CREATE UNIQUE INDEX "AgreementDocumentVersion_document_version_key" ON "AgreementDocumentVersion"("document", "version");

-- AddForeignKey
ALTER TABLE "AgreementDocumentVersion" ADD CONSTRAINT "AgreementDocumentVersion_adoptedById_fkey" FOREIGN KEY ("adoptedById") REFERENCES "Person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


COMMIT;
