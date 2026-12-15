BEGIN;

CREATE TYPE "SigningRequestStatus" AS ENUM ('PENDING_EXTERNAL_ACTION', 'ACTIVE', 'ARCHIVED');

-- Ids come from the combined table's sequence, so no id ever names a row in both tables.
CREATE TABLE "SigningRequest" (
    "id" INTEGER NOT NULL DEFAULT nextval('"OrgMembershipProcess_id_seq"'::regclass),
    "document" "AgreementDocument" NOT NULL,
    "orgMembershipId" INTEGER,
    "subjectPersonId" INTEGER,
    "agreementVersion" INTEGER,
    "agreementSha256" TEXT,
    "zohoEnvelopeId" TEXT,
    "zohoActionId" TEXT,
    "zohoClaimedAt" TIMESTAMP(3),
    "claimedById" INTEGER,
    "contractSignedAt" TIMESTAMP(3),
    "signedById" INTEGER,
    "signatureSource" "AgreementSignatureSource",
    "archivedAt" TIMESTAMP(3),
    "archivedReason" "CloseReason",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stageEnteredAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "status" "SigningRequestStatus" GENERATED ALWAYS AS (
        CASE
            WHEN "archivedAt" IS NOT NULL THEN 'ARCHIVED'::"SigningRequestStatus"
            WHEN "contractSignedAt" IS NOT NULL THEN 'ACTIVE'::"SigningRequestStatus"
            ELSE 'PENDING_EXTERNAL_ACTION'::"SigningRequestStatus"
        END
    ) STORED NOT NULL,

    CONSTRAINT "SigningRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SigningRequest_orgMembershipId_idx" ON "SigningRequest"("orgMembershipId");
CREATE INDEX "SigningRequest_subjectPersonId_idx" ON "SigningRequest"("subjectPersonId");

ALTER TABLE "SigningRequest" ADD CONSTRAINT "SigningRequest_orgMembershipId_fkey"
    FOREIGN KEY ("orgMembershipId") REFERENCES "OrgMembership"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- SET NULL: code still serving deletes a merged-away person without moving this table's rows.
ALTER TABLE "SigningRequest" ADD CONSTRAINT "SigningRequest_subjectPersonId_fkey"
    FOREIGN KEY ("subjectPersonId") REFERENCES "Person"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SigningRequest" ADD CONSTRAINT "SigningRequest_claimedById_fkey"
    FOREIGN KEY ("claimedById") REFERENCES "Person"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SigningRequest" ADD CONSTRAINT "SigningRequest_signedById_fkey"
    FOREIGN KEY ("signedById") REFERENCES "Person"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The household request an application waits on. Nullable: code still serving writes none.
ALTER TABLE "OrgMembershipProcess" ADD COLUMN "signingRequestId" INTEGER;
CREATE INDEX "OrgMembershipProcess_signingRequestId_idx" ON "OrgMembershipProcess"("signingRequestId");
ALTER TABLE "OrgMembershipProcess" ADD CONSTRAINT "OrgMembershipProcess_signingRequestId_fkey"
    FOREIGN KEY ("signingRequestId") REFERENCES "SigningRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- >>> SIGNING BACKFILL START
-- Each process row's latest close, from its audit rows.
CREATE TEMP TABLE process_close ON COMMIT DROP AS
SELECT DISTINCT ON ("affectedEntityId") "affectedEntityId" AS process_id, "newData" ->> 'reason' AS reason, "actorSystem"
FROM "AuditLog"
WHERE "tableName" = 'OrgMembershipProcess' AND "newData" ->> 'status' = 'ARCHIVED'
ORDER BY "affectedEntityId", "id" DESC;
CREATE INDEX ON process_close (process_id);

-- Every agreement row, under its own id. A signed row with no signing time is copied as
-- it is, and derives as unsigned. Its close time comes from its status, which code still
-- serving keeps current, and its reason from the audit row of its latest close.
INSERT INTO "SigningRequest" (
    "id", "document", "orgMembershipId", "subjectPersonId", "agreementVersion", "agreementSha256",
    "zohoEnvelopeId", "zohoActionId", "zohoClaimedAt", "claimedById", "contractSignedAt", "signedById",
    "signatureSource", "archivedAt", "archivedReason", "createdAt", "stageEnteredAt"
)
SELECT p."id",
       (CASE WHEN p."kind" = 'KEY_VOLUNTEER_AGREEMENT' THEN 'KEY_VOLUNTEER' ELSE 'MEMBERSHIP' END)::"AgreementDocument",
       CASE WHEN p."kind" = 'MEMBERSHIP_RESIGN' THEN p."orgMembershipId" END,
       CASE WHEN p."kind" = 'MEMBERSHIP_RESIGN' THEN NULL ELSE p."subjectPersonId" END,
       p."agreementVersion", p."agreementSha256",
       p."zohoEnvelopeId", p."zohoActionId", p."zohoClaimedAt", p."zohoSignerPersonId", p."contractSignedAt",
       CASE WHEN p."contractSignedAt" IS NOT NULL THEN p."zohoSignerPersonId" END,
       p."signatureSource",
       CASE WHEN p."status" = 'ARCHIVED' THEN COALESCE(p."archivedAt", p."stageEnteredAt", p."createdAt") END,
       CASE WHEN p."status" = 'ARCHIVED' THEN (CASE
           WHEN c.reason = 'Key Volunteer role removed' THEN 'RECALL'
           WHEN c.reason LIKE 'Household application % signed'
             OR c.reason LIKE '% adopted with minimum %'
             OR c.reason LIKE '% minimum changed to %' THEN 'SUPERSEDED'
           WHEN c.reason IN ('open Key Volunteer agreement superseded by a signed current one on participant merge',
                             'duplicate Key Volunteer agreement resolved by participant merge') THEN 'MERGE'
           WHEN c."actorSystem" = 'system:person-agreement-close-on-lead' THEN 'LEAD'
           WHEN c.reason LIKE 'closed unsigned at the end of %' THEN 'YEAR_ENDED'
           ELSE 'BOARD'
       END)::"CloseReason" END,
       p."createdAt", p."stageEnteredAt"
FROM "OrgMembershipProcess" p
LEFT JOIN process_close c ON c.process_id = p."id"
WHERE p."kind" IN ('PERSON_AGREEMENT', 'KEY_VOLUNTEER_AGREEMENT', 'MEMBERSHIP_RESIGN')
ON CONFLICT ("id") DO NOTHING;

-- A request of its own for every open household application and every one with any
-- signing data, its id drawn from the shared sequence.
CREATE TEMP TABLE application_request ON COMMIT DROP AS
SELECT p."id" AS process_id, nextval('"OrgMembershipProcess_id_seq"'::regclass)::integer AS request_id
FROM "OrgMembershipProcess" p
WHERE p."kind" IN ('INITIAL', 'RENEWAL')
  AND p."signingRequestId" IS NULL
  AND (
      p."status" NOT IN ('ACTIVE', 'ARCHIVED')
      OR p."zohoEnvelopeId" IS NOT NULL OR p."zohoActionId" IS NOT NULL OR p."zohoSignerPersonId" IS NOT NULL
      OR p."zohoClaimedAt" IS NOT NULL OR p."contractSignedAt" IS NOT NULL OR p."agreementVersion" IS NOT NULL
      OR p."agreementSha256" IS NOT NULL OR p."signatureSource" IS NOT NULL
  );

-- A closed application's request closes with it.
INSERT INTO "SigningRequest" (
    "id", "document", "orgMembershipId", "subjectPersonId", "agreementVersion", "agreementSha256",
    "zohoEnvelopeId", "zohoActionId", "zohoClaimedAt", "claimedById", "contractSignedAt", "signedById",
    "signatureSource", "archivedAt", "archivedReason", "createdAt", "stageEnteredAt"
)
SELECT r.request_id, 'MEMBERSHIP'::"AgreementDocument", p."orgMembershipId", NULL,
       p."agreementVersion", p."agreementSha256",
       p."zohoEnvelopeId", p."zohoActionId", p."zohoClaimedAt", p."zohoSignerPersonId", p."contractSignedAt",
       CASE WHEN p."contractSignedAt" IS NOT NULL THEN p."zohoSignerPersonId" END,
       p."signatureSource",
       CASE WHEN p."status" = 'ARCHIVED' THEN COALESCE(p."archivedAt", p."stageEnteredAt", p."createdAt") END,
       CASE WHEN p."status" = 'ARCHIVED' THEN 'APPLICATION_CLOSED'::"CloseReason" END,
       p."createdAt",
       CASE WHEN p."status" = 'ARCHIVED' THEN COALESCE(p."archivedAt", p."stageEnteredAt", p."createdAt")
            ELSE COALESCE(p."contractSignedAt", p."createdAt") END
FROM application_request r
JOIN "OrgMembershipProcess" p ON p."id" = r.process_id;

UPDATE "OrgMembershipProcess" p
SET "signingRequestId" = r.request_id
FROM application_request r
WHERE p."id" = r.process_id;

-- >>> SIGNING BACKFILL END

COMMIT;
