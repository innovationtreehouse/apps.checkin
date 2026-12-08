-- Agreement minimum changes: the Board raises or lowers an agreement's minimum
-- version without adopting a new file. Creates one table; nothing else changes.
BEGIN;
-- CreateTable
CREATE TABLE "AgreementMinimumChange" (
    "id" SERIAL NOT NULL,
    "document" "AgreementDocument" NOT NULL,
    "minimumVersion" INTEGER NOT NULL,
    "resignTiming" "AgreementResignTiming",
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changedById" INTEGER NOT NULL,
    "note" TEXT,

    CONSTRAINT "AgreementMinimumChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgreementMinimumChange_document_changedAt_idx" ON "AgreementMinimumChange"("document", "changedAt");

-- CreateIndex
CREATE INDEX "AgreementMinimumChange_changedById_idx" ON "AgreementMinimumChange"("changedById");

-- AddForeignKey
ALTER TABLE "AgreementMinimumChange" ADD CONSTRAINT "AgreementMinimumChange_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "Person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
