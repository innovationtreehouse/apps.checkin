import prisma from "@/lib/prisma";
import { ServiceError } from "@checkin/component-kit";
import { personActor, recordAudit } from "@/lib/auditActor";
import { lockOrgMembershipRows, lockProcessRows } from "@/lib/lockOrder";
import { settleHouseholdBg } from "@/lib/membership/settleHouseholdBg";
import { REVERSAL_KINDS, lockOrderReversal, paidOnOrder } from "./exceptions";

/**
 * The Board's "Dispute won" on an open CHARGEBACK problem: the money stayed with us,
 * so the order's reversal no longer holds anything. Resolves the problem with the
 * Board's note, clears the order's ledger row, takes the reversal mark off the
 * applications paid on it, and sends a held application back through its
 * background-check settle, which activates it if the household still qualifies.
 * Refused for a ledger row first recorded as a refund or cancellation, and while the
 * order has another open reversal problem. Takes the locks recordReversal takes, in
 * its order. Returns the ids of the applications it unmarked.
 */
export async function clearWonDispute(exceptionId: number, actorId: number, note: string): Promise<number[]> {
    const exception = await prisma.paymentException.findUnique({ where: { id: exceptionId }, select: { kind: true, status: true, shopifyOrderId: true } });
    if (!exception || exception.status === "RESOLVED") throw new ServiceError(409, "No open payment exception with that ID");
    const order = exception.shopifyOrderId;
    if (exception.kind !== "CHARGEBACK" || !order) throw new ServiceError(409, "Only a chargeback on a store order can be cleared as a won dispute.");
    const actor = personActor(actorId);

    const { unmarked, held } = await prisma.$transaction(async (tx) => {
        const paid = await tx.orgMembershipProcess.findMany({ where: paidOnOrder(order), select: { id: true, orgMembershipId: true } });
        const ids = paid.map((p) => p.id);
        await lockOrgMembershipRows(tx, paid.map((p) => p.orgMembershipId));
        await lockProcessRows(tx, ids);
        await lockOrderReversal(tx, order);
        if (await tx.orgMembershipProcess.count({ where: { ...paidOnOrder(order), id: { notIn: ids } } })) {
            throw new ServiceError(409, "A payment on this order was recorded while you were looking. Reload and try again.");
        }
        const ledger = await tx.orderReversal.findUnique({ where: { shopifyOrderId: order }, select: { kind: true, clearedAt: true } });
        if (ledger && ledger.kind !== "CHARGEBACK") throw new ServiceError(409, "This order was refunded or cancelled; only a dispute can be cleared.");
        const others = await tx.paymentException.count({
            where: { shopifyOrderId: order, kind: { in: REVERSAL_KINDS }, status: { not: "RESOLVED" }, id: { not: exceptionId } },
        });
        if (others) throw new ServiceError(409, "This order has another open refund, cancellation or dispute problem. Settle that one first.");

        const now = new Date();
        const resolution = { status: "RESOLVED" as const, resolvedById: actorId, resolvedAt: now, resolutionNote: note };
        const { count } = await tx.paymentException.updateMany({ where: { id: exceptionId, status: { in: ["OPEN", "ACKNOWLEDGED"] } }, data: resolution });
        if (!count) throw new ServiceError(409, "No open payment exception with that ID");
        await recordAudit(tx, actor, { action: "EDIT", tableName: "PaymentException", affectedEntityId: exceptionId, newData: { ...resolution, resolvedAt: now.toISOString(), disputeWon: true } });

        if (ledger && !ledger.clearedAt) {
            await tx.orderReversal.update({ where: { shopifyOrderId: order }, data: { clearedAt: now } });
        }
        const marked = await tx.orgMembershipProcess.findMany({
            where: { id: { in: ids }, paymentReversedAt: { not: null } },
            select: { id: true, status: true, paymentReversedAt: true, bgClearedAt: true, orgMembership: { select: { householdId: true } } },
        });
        const held: number[] = [];
        for (const row of marked) {
            // A held row's clearance stamp is taken off so its settle judges the check again.
            const reclear = row.status === "PENDING_BG_CLEARANCE" && row.bgClearedAt !== null;
            await tx.orgMembershipProcess.update({ where: { id: row.id }, data: { paymentReversedAt: null, ...(reclear ? { bgClearedAt: null } : {}) } });
            await recordAudit(tx, actor, {
                action: "EDIT",
                tableName: "OrgMembershipProcess",
                affectedEntityId: row.id,
                oldData: { paymentReversedAt: row.paymentReversedAt!.toISOString(), ...(reclear ? { bgClearedAt: row.bgClearedAt!.toISOString() } : {}) },
                newData: { paymentReversedAt: null, ...(reclear ? { bgClearedAt: null } : {}), disputeWonOrder: order, exceptionId },
            });
            if (reclear && row.orgMembership) held.push(row.orgMembership.householdId);
        }
        return { unmarked: marked.map((m) => m.id), held };
    });

    for (const householdId of new Set(held)) await settleHouseholdBg(householdId);
    return unmarked;
}
