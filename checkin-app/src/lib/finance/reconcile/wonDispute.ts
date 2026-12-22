import prisma from "@/lib/prisma";
import { ServiceError } from "@checkin/component-kit";
import { personActor, recordAudit } from "@/lib/auditActor";
import { lockOrgMembershipRows, lockProcessRows } from "@/lib/lockOrder";
import { settleAfterEvent } from "@/lib/membership/settleHouseholdBg";
import { orderDisputesReturned } from "@/lib/shopifyRead/client";
import { readLiveReversal } from "./liveOrder";
import { REVERSAL_KINDS, lockOrderReversal, paidOnOrder, type PaymentExceptionKind } from "./exceptions";

/** The order's reversal problems a won dispute settles: the chargeback itself and what it held back. */
const CLEARED_WITH: PaymentExceptionKind[] = ["CHARGEBACK", "REVERSED_BEFORE_ACTIVATION"];

/**
 * The Board's "Record dispute won" on an open CHARGEBACK problem: the money stayed with us,
 * so the order's reversal no longer holds anything. Resolves the problem, and the
 * order's open REVERSED_BEFORE_ACTIVATION problems the dispute raised, with the
 * Board's note; clears the order's ledger row; takes the reversal mark off the
 * applications paid on it; and sends a held application back through its
 * background-check settle, which activates it if the household still qualifies.
 * Refused unless the store's balance records show the disputed money returned, while
 * the store shows the order refunded or cancelled (the settle would block it again at
 * once), for a ledger row first recorded as a refund or cancellation, and while the
 * order has an open refund or cancellation problem. Takes the locks recordReversal takes, in its
 * order. Returns the ids of the applications it unmarked.
 */
export async function clearWonDispute(exceptionId: number, actorId: number, note: string): Promise<number[]> {
    const exception = await prisma.paymentException.findUnique({ where: { id: exceptionId }, select: { kind: true, status: true, shopifyOrderId: true } });
    if (!exception || exception.status === "RESOLVED") throw new ServiceError(409, "No open payment exception with that ID");
    const order = exception.shopifyOrderId;
    if (exception.kind !== "CHARGEBACK" || !order) throw new ServiceError(409, "Only a chargeback on a store order can be cleared as a won dispute.");
    const returned = await orderDisputesReturned(`gid://shopify/Order/${order}`);
    if (returned === null) throw new ServiceError(503, "The store's payment records are not connected, so the dispute's outcome cannot be checked.");
    if (!returned) throw new ServiceError(409, "The store's payment records do not show this dispute's money returned yet. Wait for the next sync, or check the dispute in Shopify.");
    const live = await readLiveReversal(order).catch(() => {
        throw new ServiceError(503, "The store could not be asked about this order. Try again shortly.");
    });
    if (live) throw new ServiceError(409, "The store shows this order refunded or cancelled, so the dispute's win does not release it. Record the refund instead.");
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
            where: { shopifyOrderId: order, kind: { in: REVERSAL_KINDS.filter((k) => !CLEARED_WITH.includes(k)) }, status: { not: "RESOLVED" } },
        });
        if (others) throw new ServiceError(409, "This order has an open refund or cancellation problem. Settle that one first.");

        const now = new Date();
        const resolution = { status: "RESOLVED" as const, resolvedById: actorId, resolvedAt: now, resolutionNote: note };
        const { count } = await tx.paymentException.updateMany({ where: { id: exceptionId, status: { in: ["OPEN", "ACKNOWLEDGED"] } }, data: resolution });
        if (!count) throw new ServiceError(409, "No open payment exception with that ID");
        const raisedByDispute = await tx.paymentException.findMany({
            where: { shopifyOrderId: order, kind: { in: CLEARED_WITH }, status: { not: "RESOLVED" } },
            select: { id: true },
        });
        if (raisedByDispute.length) await tx.paymentException.updateMany({ where: { id: { in: raisedByDispute.map((e) => e.id) } }, data: resolution });
        for (const id of [exceptionId, ...raisedByDispute.map((e) => e.id)]) {
            await recordAudit(tx, actor, { action: "EDIT", tableName: "PaymentException", affectedEntityId: id, newData: { ...resolution, resolvedAt: now.toISOString(), disputeWon: true } });
        }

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

    for (const householdId of new Set(held)) await settleAfterEvent(householdId, "a won dispute", {}, { exceptionId });
    return unmarked;
}
