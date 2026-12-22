import type { BoardSettings } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db-client";

/** The BoardSettings column defaults; a missing row reads as these. */
export const BOARD_SETTINGS_DEFAULTS: Omit<BoardSettings, "updatedAt"> = {
    id: 1,
    standardMembershipFeeCents: 0,
    volunteerMembershipFeeCents: 0,
    orgMembershipYearBoundary: null,
    volunteerFamilyDiscountCode: null,
    bgRecheckMonths: 0,
    keyVolunteerAgreementVersion: 2,
    devSigningTarget: null,
    emailFromAddress: null,
    emailReplyToAddress: null,
    taxIdNumber: null,
    boardEmailAddress: null,
    financeContactEmail: null,
    financeAlertEmailAddress: null,
    sysadminEmailAddress: null,
    bgReviewerEmailAddress: null,
    financeAlertEmailBouncedAt: null,
    boardEmailBouncedAt: null,
    sysadminEmailBouncedAt: null,
    bgReviewerEmailBouncedAt: null,
    shopifyOrgMembershipProductId: null,
    shopifyPriceSyncedAt: null,
    shopifyReconcileCursorAt: null,
    shopifyReconcileCursorGid: null,
    shopifyReconcileLeaseUntil: null,
    shopifyReconcileLeaseToken: null,
    releasedLibraries: [],
    programStoreClosedAt: null,
};

/**
 * Creates the BoardSettings row with the column defaults if it is missing, for a
 * writer that locks the row or updates it on a condition. Safe under concurrent calls.
 */
export async function ensureBoardSettingsRow(db: DbClient): Promise<void> {
    await db.boardSettings.createMany({ data: [{ id: 1 }], skipDuplicates: true });
}
