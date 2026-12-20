import prisma from "@/lib/prisma";
import type { OrgMembershipProcess } from "@/generated/prisma/client";
import { ReviewError, applicantHousehold } from "@/lib/membership/review";
import { DENY_CLOSE_REASON, fromWhere, isStoredStatus, refundLandsIn, type StoredStatus } from "@/lib/membership/lifecycle";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { personActor, systemActor, type AuditActor } from "@/lib/auditActor";
import { lockProcessRows } from "@/lib/lockOrder";
import { closePlanRequest, lockOpenPlanRequests, lockPaymentRows, refundPayingRow } from "@/lib/membership/paymentRows";
import { copySigningToRequests } from "@/lib/membership/signingRequestCopy";

const STORE_REFUND_ACTOR = "webhook:shopify-refund";

/**
 * Board "Record refund": records a refund already made in Shopify by clearing
 * `paidAt`, on any paid application that never became a membership. It lands in the
 * step `REFUND_LANDS_IN` names; the background check is untouched and a BLOCKED row
 * stays BLOCKED. On a DENIED household the application closes instead, from that
 * step, as the denial closed its unpaid ones. Any payment-plan request stays ended.
 * `shopifyOrderId` is kept, and the audit row records it: the reconciler reads that
 * row to know the refunded order is accounted for, so it neither re-activates nor
 * re-flags it after a re-payment overwrites the column.
 */
export async function recordRefund(processId: number, actorId: number, reason: string) {
    const process = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
    if (!process) throw new ReviewError("not_found", "Application not found.");
    if (await hasHouseholdConflict(prisma, actorId, await applicantHousehold(prisma, process))) {
        throw new ReviewError("same_household_applicant", "You cannot record a refund on your own household's application — someone outside your household must.");
    }
    return applyRefund(process, personActor(actorId), reason);
}

/**
 * A full store refund on a DENIED household's paid application records itself, as
 * "Record refund" would; the caller has checked the refund is full. Returns true
 * when it recorded one; false when the order is not this application's payment,
 * the household is not DENIED, or nothing is left to refund.
 */
export async function recordDeniedStoreRefund(processId: number, shopifyOrderId: string): Promise<boolean> {
    return recordStoreRefund(processId, shopifyOrderId, (p) => p.orgMembership?.status === "DENIED");
}

/**
 * A full store refund on a BLOCKED application is the refund the Board asked for:
 * it records itself and the application stays BLOCKED. Same contract as
 * `recordDeniedStoreRefund`, for an application that is BLOCKED.
 */
export async function recordBlockedStoreRefund(processId: number, shopifyOrderId: string): Promise<boolean> {
    return recordStoreRefund(processId, shopifyOrderId, (p) => p.status === "BLOCKED");
}

async function recordStoreRefund(
    processId: number,
    shopifyOrderId: string,
    applies: (p: OrgMembershipProcess & { orgMembership: { status: string } | null }) => boolean,
): Promise<boolean> {
    const process = await prisma.orgMembershipProcess.findUnique({ where: { id: processId }, include: { orgMembership: { select: { status: true } } } });
    if (!process || !applies(process)) return false;
    if (process.shopifyOrderId !== shopifyOrderId || !process.paidAt || !landingOf(process.status)) return false;
    try {
        await applyRefund(process, systemActor(STORE_REFUND_ACTOR), `Store refund on order ${shopifyOrderId}`);
        return true;
    } catch (e: unknown) {
        // Another writer cleared the payment first.
        if (e instanceof ReviewError && e.code === "wrong_phase") return false;
        throw e;
    }
}

/**
 * Where a refund lands the application, from the step it is held at. A refund-owed
 * status names no held step, so it is refused rather than given a default landing.
 */
function landingOf(held: OrgMembershipProcess["status"]): StoredStatus | null {
    if (!isStoredStatus(held)) {
        throw new ReviewError("held_step_unknown", "This application's held step can't be read, so the refund was not recorded. Please report this to the system administrator.");
    }
    return refundLandsIn(held);
}

async function applyRefund(process: OrgMembershipProcess, actor: AuditActor, reason: string) {
    if (!process.paidAt) throw new ReviewError("wrong_phase", "This application has no payment recorded.");
    const to = landingOf(process.status);
    if (!to) throw new ReviewError("wrong_phase", "A refund can only be recorded on a paid application that has not become a membership.");

    return prisma.$transaction(async (tx) => {
        // The membership row before the application: the order lib/lockOrder.ts states.
        const [membership] = process.orgMembershipId === null
            ? []
            : await tx.$queryRaw<{ status: string }[]>`SELECT status FROM "OrgMembership" WHERE id = ${process.orgMembershipId} FOR UPDATE`;
        await lockProcessRows(tx, [process.id]);
        await lockOpenPlanRequests(tx, process.id);
        await lockPaymentRows(tx, process.id);
        const closes = membership?.status === "DENIED";
        const landsIn = closes ? "ARCHIVED" as const : to;
        const now = new Date();
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: process.id, ...fromWhere(process.status), paidAt: { not: null } },
            data: {
                paidAt: null,
                refundOwedAt: null,
                paymentReversedAt: null,
                isPaymentPlanRequested: false,
                ...(closes
                    ? { status: "ARCHIVED", archivedFromStatus: to, stageEnteredAt: now, archivedAt: now, archivedReason: "DENIAL" }
                    : to !== process.status && { status: to, stageEnteredAt: now }),
            },
        });
        if (count !== 1) throw new ReviewError("wrong_phase", "This application changed while you were looking at it. Reload and try again.");
        await refundPayingRow(tx, process.id, {
            refundedAt: now,
            refundedBy: actor,
            refundSource: actor.actorSystem === STORE_REFUND_ACTOR ? "STORE" : "BOARD",
            refundReason: reason,
        });
        await closePlanRequest(tx, process.id, "WITHDRAWN", { decidedBy: actor, decidedAt: now, reason: null });
        if (closes) await copySigningToRequests(tx, [process.id]);
        await tx.auditLog.create({
            data: {
                ...actor,
                action: "EDIT",
                tableName: "OrgMembershipProcess",
                affectedEntityId: process.id,
                oldData: { status: process.status, paidAt: process.paidAt!.toISOString(), shopifyOrderId: process.shopifyOrderId },
                newData: { status: landsIn, paidAt: null, refundRecorded: true, reason, ...(closes ? { closeReason: DENY_CLOSE_REASON } : {}) },
            },
        });
        return { status: landsIn };
    });
}
