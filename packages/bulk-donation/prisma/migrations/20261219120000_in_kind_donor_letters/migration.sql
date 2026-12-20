BEGIN;

ALTER TABLE "in_kind_donations" ADD COLUMN "donor_email" TEXT;
ALTER TABLE "in_kind_donations" ADD COLUMN "donor_no_email" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "manual_in_kind_donations" ADD COLUMN "donor_email" TEXT;
ALTER TABLE "manual_in_kind_donations" ADD COLUMN "donor_no_email" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "in_kind_donor_letters" (
    "id" SERIAL NOT NULL,
    "org_id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "gift_id" INTEGER NOT NULL,
    "handed_over_at" TIMESTAMP(3),
    "not_owed_at" TIMESTAMP(3),
    "not_owed_reason" TEXT,
    "first_failed_at" TIMESTAMP(3),
    "failure_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "in_kind_donor_letters_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "in_kind_donor_letters_org_id_source_gift_id_key" ON "in_kind_donor_letters"("org_id", "source", "gift_id");
CREATE INDEX "in_kind_donor_letters_open_idx" ON "in_kind_donor_letters"("org_id", "handed_over_at", "not_owed_at", "first_failed_at");

COMMIT;
