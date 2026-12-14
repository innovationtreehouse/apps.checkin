BEGIN;

CREATE TYPE "CheckGate" AS ENUM ('NOT_STARTED', 'UNDERWAY', 'CLEARED', 'BLOCKED');

-- One close reason for applications and signing requests alike.
CREATE TYPE "CloseReason" AS ENUM ('BOARD', 'DENIAL', 'MERGE', 'REVIEW_CLOSED', 'WRONG_PERSON', 'SUPERSEDED', 'RECALL', 'LEAD', 'APPLICATION_CLOSED');

-- Nullable or defaulted: code still serving the deploy drain writes none of them.
ALTER TABLE "OrgMembershipProcess"
    ADD COLUMN "submittedAt" TIMESTAMP(3),
    ADD COLUMN "refundOwedAt" TIMESTAMP(3),
    ADD COLUMN "checkGate" "CheckGate" NOT NULL DEFAULT 'NOT_STARTED',
    ADD COLUMN "blockedAt" TIMESTAMP(3),
    ADD COLUMN "archivedAt" TIMESTAMP(3),
    ADD COLUMN "archivedReason" "CloseReason";

-- >>> TRACKS BACKFILL START
-- The application audit rows, read once. AuditLog has no index on the entity id.
CREATE TEMP TABLE process_audit ON COMMIT DROP AS
SELECT "id", "timestamp", "affectedEntityId" AS process_id,
       "oldData" ->> 'status' AS from_status,
       "newData" ->> 'status' AS to_status,
       "newData"
FROM "AuditLog"
WHERE "tableName" = 'OrgMembershipProcess';
CREATE INDEX ON process_audit (process_id, "id");

-- The step each row stands at: its status, or for a closed row the step it closed from.
CREATE TEMP TABLE process_step ON COMMIT DROP AS
SELECT p."id",
       (CASE WHEN p."status" = 'ARCHIVED' THEN p."archivedFromStatus" ELSE p."status" END)::text AS step,
       -- A household application's block is a check review's when its latest entry into
       -- BLOCKED, other than a reopen, gave the check-review reason. Any other block is legacy.
       COALESCE((
           SELECT a."newData" ->> 'reason' = 'check review rejected'
           FROM process_audit a
           WHERE a.process_id = p."id"
             AND a.to_status = 'BLOCKED'
             AND a.from_status IS DISTINCT FROM 'BLOCKED'
             AND (a."newData" ->> 'unarchived') IS DISTINCT FROM 'true'
           ORDER BY a."id" DESC
           LIMIT 1
       ), false) AS review_block,
       (
           SELECT max(a."timestamp")
           FROM process_audit a
           WHERE a.process_id = p."id" AND a.to_status = 'BLOCKED' AND a.from_status IS DISTINCT FROM 'BLOCKED'
       ) AS last_blocked
FROM "OrgMembershipProcess" p;
CREATE INDEX ON process_step ("id");

-- Closed: when, from the stamp the close wrote.
UPDATE "OrgMembershipProcess"
SET "archivedAt" = COALESCE("stageEnteredAt", "createdAt")
WHERE "status" = 'ARCHIVED';

-- Why a household application or check review closed, from its latest close's audit row.
-- A denial's close is DENIAL, and every other household close is the Board's.
UPDATE "OrgMembershipProcess" p
SET "archivedReason" = (CASE
        WHEN c.nd ->> 'reason' IN ('household denied', 'closed unjudged: household denied')
          OR c.nd ->> 'closeReason' = 'household denied' THEN 'DENIAL'
        WHEN p."kind" = 'PERSON_BG' AND c.nd ->> 'action' = 'closed: opened for the wrong person' THEN 'WRONG_PERSON'
        WHEN p."kind" = 'PERSON_BG' AND c.nd ->> 'reason' = 'duplicate PERSON_BG resolved by participant merge' THEN 'MERGE'
        WHEN p."kind" = 'PERSON_BG' THEN 'REVIEW_CLOSED'
        ELSE 'BOARD'
    END)::"CloseReason"
FROM (
    SELECT q."id",
           (SELECT a."newData" FROM process_audit a
            WHERE a.process_id = q."id" AND a.to_status = 'ARCHIVED'
            ORDER BY a."id" DESC LIMIT 1) AS nd
    FROM "OrgMembershipProcess" q
    WHERE q."status" = 'ARCHIVED' AND q."kind" IN ('INITIAL', 'RENEWAL', 'PERSON_BG')
) c
WHERE p."id" = c."id";

-- Submitted: a household application past its intake or renewal confirmation, at the
-- time its audit row records leaving that step, else when it was created.
UPDATE "OrgMembershipProcess" p
SET "submittedAt" = COALESCE((
        SELECT min(a."timestamp") FROM process_audit a
        WHERE a.process_id = p."id"
          AND a.from_status IN ('INTAKE', 'PENDING_RENEWAL')
          AND a.to_status IN ('PENDING_EXTERNAL_ACTION', 'PENDING_BG_REVIEW', 'PENDING_PAYMENT', 'PENDING_BG_CLEARANCE', 'ACTIVE', 'RENEWAL_PENDING_BG')
    ), p."createdAt")
FROM process_step s
WHERE s."id" = p."id"
  AND p."kind" IN ('INITIAL', 'RENEWAL')
  AND s.step IS DISTINCT FROM 'INTAKE'
  AND s.step IS DISTINCT FROM 'PENDING_RENEWAL'
  AND (
      s.step IN ('PENDING_EXTERNAL_ACTION', 'PENDING_BG_REVIEW', 'PENDING_PAYMENT', 'PENDING_BG_CLEARANCE', 'ACTIVE', 'RENEWAL_PENDING_BG')
      OR EXISTS (
          SELECT 1 FROM process_audit a
          WHERE a.process_id = p."id"
            AND a.from_status IN ('INTAKE', 'PENDING_RENEWAL')
            AND a.to_status IN ('PENDING_EXTERNAL_ACTION', 'PENDING_BG_REVIEW', 'PENDING_PAYMENT', 'PENDING_BG_CLEARANCE', 'ACTIVE', 'RENEWAL_PENDING_BG')
      )
  );

-- A check review's rejection, and a household application's legacy block.
UPDATE "OrgMembershipProcess" p
SET "blockedAt" = CASE WHEN p."status" = 'BLOCKED' THEN COALESCE(p."stageEnteredAt", s.last_blocked, p."createdAt")
                       ELSE COALESCE(s.last_blocked, p."createdAt") END
FROM process_step s
WHERE s."id" = p."id"
  AND s.step = 'BLOCKED'
  AND (p."kind" = 'PERSON_BG' OR (p."kind" IN ('INITIAL', 'RENEWAL') AND NOT s.review_block));

-- The household check gate, so each row's derived step matches its stored one. The
-- drift report recomputes it for every open application from the people's reviews.
UPDATE "OrgMembershipProcess" p
SET "checkGate" = (CASE
        WHEN s.step = 'BLOCKED' AND s.review_block THEN 'BLOCKED'
        WHEN s.step = 'ACTIVE' THEN 'CLEARED'
        WHEN s.step = 'PENDING_BG_CLEARANCE' THEN 'UNDERWAY'
        WHEN s.step = 'PENDING_EXTERNAL_ACTION' AND p."contractSignedAt" IS NOT NULL THEN 'NOT_STARTED'
        WHEN p."bgClearedAt" IS NOT NULL THEN 'CLEARED'
        WHEN s.step = 'PENDING_PAYMENT' OR p."bgConsentAt" IS NOT NULL THEN 'UNDERWAY'
        ELSE 'NOT_STARTED'
    END)::"CheckGate"
FROM process_step s
WHERE s."id" = p."id" AND p."kind" IN ('INITIAL', 'RENEWAL');

-- A denied household's paid open application owes its refund from the denial.
UPDATE "OrgMembershipProcess" p
SET "refundOwedAt" = COALESCE((
        SELECT max(a."timestamp") FROM "AuditLog" a
        WHERE a."tableName" = 'OrgMembership' AND a."affectedEntityId" = m."id" AND a."newData" ->> 'status' = 'DENIED'
    ), (now() AT TIME ZONE 'UTC'))
FROM "OrgMembership" m
WHERE m."id" = p."orgMembershipId"
  AND m."status" = 'DENIED'
  AND p."kind" IN ('INITIAL', 'RENEWAL')
  AND p."paidAt" IS NOT NULL
  AND p."status" NOT IN ('ARCHIVED', 'ACTIVE');

-- A signed agreement with no signing time takes it from the audit row that recorded the
-- signature. One with neither stays unsigned, and the drift report lists it.
UPDATE "OrgMembershipProcess" p
SET "contractSignedAt" = (
        SELECT max(a."timestamp") FROM process_audit a
        WHERE a.process_id = p."id" AND a.to_status = 'ACTIVE'
    )
WHERE p."kind" IN ('PERSON_AGREEMENT', 'KEY_VOLUNTEER_AGREEMENT', 'MEMBERSHIP_RESIGN')
  AND p."status" = 'ACTIVE'
  AND p."contractSignedAt" IS NULL;
-- >>> TRACKS BACKFILL END

-- The step the tracks describe, emitted from lib/membership/derivation.ts. Nothing reads
-- it yet: the drift report compares it with the stored status. Every change to this
-- expression drops and re-adds the column.
ALTER TABLE "OrgMembershipProcess" ADD COLUMN "derivedStatus" "OrgMembershipProcessStatus" GENERATED ALWAYS AS (
CASE
    WHEN "archivedAt" IS NOT NULL THEN 'ARCHIVED'::"OrgMembershipProcessStatus"
    WHEN "kind" = 'PERSON_BG'::"OrgMembershipProcessKind" AND "blockedAt" IS NOT NULL THEN 'BLOCKED'::"OrgMembershipProcessStatus"
    WHEN "kind" = 'PERSON_BG'::"OrgMembershipProcessKind" AND "bgClearedAt" IS NOT NULL THEN 'ACTIVE'::"OrgMembershipProcessStatus"
    WHEN "kind" = 'PERSON_BG'::"OrgMembershipProcessKind" THEN 'PENDING_BG_REVIEW'::"OrgMembershipProcessStatus"
    WHEN "kind" IN ('PERSON_AGREEMENT'::"OrgMembershipProcessKind", 'KEY_VOLUNTEER_AGREEMENT'::"OrgMembershipProcessKind", 'MEMBERSHIP_RESIGN'::"OrgMembershipProcessKind") AND "contractSignedAt" IS NOT NULL THEN 'ACTIVE'::"OrgMembershipProcessStatus"
    WHEN "kind" IN ('PERSON_AGREEMENT'::"OrgMembershipProcessKind", 'KEY_VOLUNTEER_AGREEMENT'::"OrgMembershipProcessKind", 'MEMBERSHIP_RESIGN'::"OrgMembershipProcessKind") THEN 'PENDING_EXTERNAL_ACTION'::"OrgMembershipProcessStatus"
    WHEN "refundOwedAt" IS NOT NULL THEN 'PENDING_REFUND'::"OrgMembershipProcessStatus"
    WHEN "blockedAt" IS NOT NULL OR "checkGate" = 'BLOCKED'::"CheckGate" THEN 'BLOCKED'::"OrgMembershipProcessStatus"
    WHEN "submittedAt" IS NULL AND "kind" = 'RENEWAL'::"OrgMembershipProcessKind" THEN 'PENDING_RENEWAL'::"OrgMembershipProcessStatus"
    WHEN "submittedAt" IS NULL THEN 'INTAKE'::"OrgMembershipProcessStatus"
    WHEN "paidAt" IS NOT NULL AND "contractSignedAt" IS NOT NULL AND "checkGate" = 'CLEARED'::"CheckGate" THEN 'ACTIVE'::"OrgMembershipProcessStatus"
    WHEN "contractSignedAt" IS NULL OR "checkGate" = 'NOT_STARTED'::"CheckGate" THEN 'PENDING_EXTERNAL_ACTION'::"OrgMembershipProcessStatus"
    WHEN "paidAt" IS NULL THEN 'PENDING_PAYMENT'::"OrgMembershipProcessStatus"
    ELSE 'PENDING_BG_CLEARANCE'::"OrgMembershipProcessStatus"
END
) STORED NOT NULL;

-- Who owns each kind of row. NOT VALID: rows already stored are not checked, every new
-- write is.
ALTER TABLE "OrgMembershipProcess" ADD CONSTRAINT "process_household_owner"
    CHECK ("kind" NOT IN ('INITIAL', 'RENEWAL', 'MEMBERSHIP_RESIGN') OR ("orgMembershipId" IS NOT NULL AND "subjectPersonId" IS NULL)) NOT VALID;
ALTER TABLE "OrgMembershipProcess" ADD CONSTRAINT "process_check_review_owner"
    CHECK ("kind" <> 'PERSON_BG' OR "subjectPersonId" IS NOT NULL OR "requestedForHouseholdId" IS NOT NULL) NOT VALID;
ALTER TABLE "OrgMembershipProcess" ADD CONSTRAINT "process_person_agreement_owner"
    CHECK ("kind" NOT IN ('PERSON_AGREEMENT', 'KEY_VOLUNTEER_AGREEMENT') OR "subjectPersonId" IS NOT NULL) NOT VALID;

COMMIT;
