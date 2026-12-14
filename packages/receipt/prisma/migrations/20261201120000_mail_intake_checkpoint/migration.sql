-- Gmail history checkpoint per mailbox, and the mail intake alerts.
BEGIN;

CREATE TABLE "receipt_mail_checkpoint" (
    "org_id" TEXT NOT NULL,
    "mailbox_address" TEXT NOT NULL,
    "history_id" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "backlog" INTEGER,
    "backlog_exact" BOOLEAN NOT NULL,
    "prior_backlog" INTEGER,

    CONSTRAINT "receipt_mail_checkpoint_pkey" PRIMARY KEY ("org_id","mailbox_address")
);

CREATE TABLE "receipt_mail_intake_alert" (
    "id" SERIAL NOT NULL,
    "org_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "raised_at" TIMESTAMP(3) NOT NULL,
    "last_seen_at" TIMESTAMP(3) NOT NULL,
    "detail" JSONB NOT NULL,
    "dismissed_at" TIMESTAMP(3),

    CONSTRAINT "receipt_mail_intake_alert_pkey" PRIMARY KEY ("id")
);

-- Prisma's schema language can't express a partial unique index.
CREATE UNIQUE INDEX "receipt_mail_intake_alert_one_open_per_kind" ON "receipt_mail_intake_alert"("org_id", "kind") WHERE "dismissed_at" IS NULL;

COMMIT;
