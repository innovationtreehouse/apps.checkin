BEGIN;

-- The derivation's new arm order, emitted from lib/membership/derivation.ts. A generated
-- column's expression can't be altered in place, so it is dropped and re-added in this
-- transaction: no other session sees the table without it. No index reads it.
ALTER TABLE "OrgMembershipProcess" DROP COLUMN "derivedStatus";
ALTER TABLE "OrgMembershipProcess" ADD COLUMN "derivedStatus" "OrgMembershipProcessStatus" GENERATED ALWAYS AS (
CASE
    WHEN "archivedAt" IS NOT NULL THEN 'ARCHIVED'::"OrgMembershipProcessStatus"
    WHEN "kind" = 'PERSON_BG'::"OrgMembershipProcessKind" AND "blockedAt" IS NOT NULL THEN 'BLOCKED'::"OrgMembershipProcessStatus"
    WHEN "kind" = 'PERSON_BG'::"OrgMembershipProcessKind" AND "bgClearedAt" IS NOT NULL THEN 'ACTIVE'::"OrgMembershipProcessStatus"
    WHEN "kind" = 'PERSON_BG'::"OrgMembershipProcessKind" THEN 'PENDING_BG_REVIEW'::"OrgMembershipProcessStatus"
    WHEN "kind" IN ('PERSON_AGREEMENT'::"OrgMembershipProcessKind", 'KEY_VOLUNTEER_AGREEMENT'::"OrgMembershipProcessKind", 'MEMBERSHIP_RESIGN'::"OrgMembershipProcessKind") AND "contractSignedAt" IS NOT NULL THEN 'ACTIVE'::"OrgMembershipProcessStatus"
    WHEN "kind" IN ('PERSON_AGREEMENT'::"OrgMembershipProcessKind", 'KEY_VOLUNTEER_AGREEMENT'::"OrgMembershipProcessKind", 'MEMBERSHIP_RESIGN'::"OrgMembershipProcessKind") THEN 'PENDING_EXTERNAL_ACTION'::"OrgMembershipProcessStatus"
    WHEN "activatedAt" IS NOT NULL THEN 'ACTIVE'::"OrgMembershipProcessStatus"
    WHEN "refundOwedAt" IS NOT NULL THEN 'PENDING_REFUND'::"OrgMembershipProcessStatus"
    WHEN "blockedAt" IS NOT NULL OR "checkGate" = 'BLOCKED'::"CheckGate" THEN 'BLOCKED'::"OrgMembershipProcessStatus"
    WHEN "submittedAt" IS NULL AND "kind" = 'RENEWAL'::"OrgMembershipProcessKind" THEN 'PENDING_RENEWAL'::"OrgMembershipProcessStatus"
    WHEN "submittedAt" IS NULL THEN 'INTAKE'::"OrgMembershipProcessStatus"
    WHEN "contractSignedAt" IS NULL THEN 'PENDING_EXTERNAL_ACTION'::"OrgMembershipProcessStatus"
    WHEN "paidAt" IS NOT NULL AND ("paymentReversedAt" IS NOT NULL OR "checkGate" <> 'CLEARED'::"CheckGate") THEN 'PENDING_BG_CLEARANCE'::"OrgMembershipProcessStatus"
    WHEN "paidAt" IS NOT NULL THEN 'ACTIVE'::"OrgMembershipProcessStatus"
    WHEN "checkGate" = 'NOT_STARTED'::"CheckGate" THEN 'PENDING_EXTERNAL_ACTION'::"OrgMembershipProcessStatus"
    ELSE 'PENDING_PAYMENT'::"OrgMembershipProcessStatus"
END
) STORED NOT NULL;

COMMIT;
