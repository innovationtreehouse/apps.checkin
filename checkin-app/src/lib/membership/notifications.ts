import prisma from "@/lib/prisma";
import { canReviewBackgroundChecks, eligibleReviewProcessIds } from "@/lib/membership/review";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/roleChecks";

export interface MembershipNotifications {
    /** Applications this background-check reviewer may currently attest. */
    pendingReviews: number;
    /** Applications stuck at BLOCKED (board/isSysadmin). */
    blocked: number;
    /** Open payment-reconciliation problems needing board action (Board only). */
    openPaymentExceptions: number;
}

/**
 * Reconciler-detected payment problems still open or acknowledged. Only the Board acts on
 * one, so everyone else gets 0.
 */
export async function openPaymentProblems(user: { isBoardMember?: boolean }): Promise<number> {
    if (!user.isBoardMember) return 0;
    return prisma.paymentException.count({ where: { status: { in: ["OPEN", "ACKNOWLEDGED"] } } });
}

/**
 * Role-relevant membership counts for the in-app red-dot indicators. One domain's
 * contribution to GET /api/notifications — kept here so the membership rules live
 * with the rest of the membership code, not in the shared notifications route.
 */
export async function getMembershipNotifications(user: {
    id: number;
    isBackgroundCheckReviewer?: boolean;
    isSysadmin?: boolean;
    isBoardMember?: boolean;
}): Promise<MembershipNotifications> {
    const pendingReviews = canReviewBackgroundChecks(user) ? (await eligibleReviewProcessIds(user.id)).length : 0;
    const isSysAdminOrBoard = hasAnyRole(user, SYSADMIN_OR_BOARD);
    const blocked = isSysAdminOrBoard ? await prisma.orgMembershipProcess.count({ where: { status: "BLOCKED" } }) : 0;
    const openPaymentExceptions = await openPaymentProblems(user);
    return { pendingReviews, blocked, openPaymentExceptions };
}
