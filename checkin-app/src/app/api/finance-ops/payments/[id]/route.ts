import { NextRequest, NextResponse } from "next/server";
import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import type { PaymentExceptionStatus, Prisma } from "@/generated/prisma/client";
import { findSelfGrantRefusal, recordSelfGrantRefusal, type GrantSubject } from "@/lib/membership/selfGrantGuard";
import { orderAttr, ordersByLegacyIds, type MirrorOrder } from "@/lib/shopifyRead/client";
import { parseCheckinAccountIds } from "@/lib/shopify/accountIds";
import { walkMergeChain } from "@/lib/person/mergeChain";
import { personActor, recordAudit } from "@/lib/auditActor";
import { ServiceError } from "@checkin/component-kit";
import { clearWonDispute } from "@/lib/finance/reconcile/wonDispute";

/**
 * PATCH /api/finance-ops/payments/[id] — the board claims, releases or resolves
 * one reconciler-detected payment problem.
 *   claim       → an OPEN problem becomes ACKNOWLEDGED, stamped with who is handling it.
 *   unclaim     → an ACKNOWLEDGED problem goes back to OPEN, whoever claimed it.
 *   resolve     → status RESOLVED, stamped with who/when + a note (required).
 *   dispute_won → a CHARGEBACK the Board records as won (note required): resolves
 *                 it and clears the order's reversal (`clearWonDispute`).
 * Only a real session may act (mirrors the payment-plans route), never on their
 * own household's problem; every change is audit-logged.
 */
export const PATCH = withAuth<{ params: Promise<{ id: string }> }>(
    { roles: ['isBoardMember'] },
    async (request: NextRequest, auth, { params }) => {
        try {
            const { id: idParam } = await params;
            const id = parseInt(idParam, 10);
            if (Number.isNaN(id)) {
                return apiError("Invalid exception ID", 400);
            }

            const body: unknown = await request.json().catch(() => null);
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
                return apiError("Request body must be a JSON object", 400);
            }
            const action = 'action' in body ? body.action : undefined;
            const note = 'note' in body ? body.note : undefined;
            if (action !== 'claim' && action !== 'unclaim' && action !== 'resolve' && action !== 'dispute_won') {
                return apiError("action must be 'claim', 'unclaim', 'resolve' or 'dispute_won'", 400);
            }
            if (note !== undefined && note !== null && typeof note !== 'string') {
                return apiError("note must be a string", 400);
            }
            const trimmedNote = typeof note === 'string' ? note.trim() : '';
            if (action === 'dispute_won' && !trimmedNote) {
                return apiError("A won dispute needs a note saying how you know it was won", 400);
            }
            if (action === 'resolve' && !trimmedNote) {
                return apiError('Marking a payment problem as handled needs a note saying what was done about it, for example "refunded in the store"', 400);
            }

            const conflict = await exceptionConflict(id, auth.user.id, { action });
            if (conflict === 'mirror-unavailable') {
                return apiError("Payment details are unavailable right now; try again shortly", 503);
            }
            if (conflict) {
                return apiError("You cannot act on a payment problem for yourself or your own household — someone outside your household must.", 403);
            }

            if (action === 'dispute_won') {
                await clearWonDispute(id, auth.user.id, trimmedNote);
                return NextResponse.json({ success: true });
            }

            const { from, data, refusal } = transition(action, auth.user.id, trimmedNote);

            const updated = await prisma.$transaction(async (tx) => {
                const { count } = await tx.paymentException.updateMany({
                    // Scope to the states the action applies to, so a second click or a
                    // second claimer is refused, not a silent re-write.
                    where: { id, status: { in: from } },
                    data,
                });
                if (count === 0) return false;
                await recordAudit(tx, personActor(auth.user.id), {
                    action: "EDIT",
                    tableName: "PaymentException",
                    affectedEntityId: id,
                    newData: data,
                });
                return true;
            });

            if (!updated) {
                return apiError(refusal, 409);
            }

            return NextResponse.json({ success: true });
        } catch (error) {
            if (error instanceof ServiceError) return apiError(error.message, error.status);
            logger.error("Failed to update payment exception:", error);
            await logBackendError(error, "PATCH /api/finance-ops/payments/[id]");
            return apiError("Failed to update payment exception", 500);
        }
    }
);

type Transition = {
    from: PaymentExceptionStatus[];
    data: Prisma.PaymentExceptionUncheckedUpdateManyInput;
    /** Shown when the row is in none of the `from` states. */
    refusal: string;
};

/** The states an action applies to and what it writes. */
function transition(action: 'claim' | 'unclaim' | 'resolve', actorId: number, note: string): Transition {
    switch (action) {
        case 'claim':
            return {
                from: ['OPEN'],
                data: { status: 'ACKNOWLEDGED', claimedById: actorId, claimedAt: new Date() },
                refusal: "This payment problem is already claimed or handled.",
            };
        case 'unclaim':
            return {
                from: ['ACKNOWLEDGED'],
                data: { status: 'OPEN', claimedById: null, claimedAt: null },
                refusal: "This payment problem is not claimed.",
            };
        case 'resolve':
            return {
                from: ['OPEN', 'ACKNOWLEDGED'],
                data: { status: 'RESOLVED', resolvedById: actorId, resolvedAt: new Date(), resolutionNote: note },
                refusal: "This payment problem is already handled.",
            };
    }
}

/**
 * Whether the actor is, or shares a household with, anyone the exception is
 * about: its person, its membership process's household or background-check
 * subject, or the order's payer (customer email). Uses the shared self-grant
 * guard, so a refusal is audited and an actor with no household is refused.
 * Fails closed when the order's payer can't be read.
 */
async function exceptionConflict(id: number, actorId: number, attempted: Prisma.InputJsonObject): Promise<boolean | 'mirror-unavailable'> {
    const exception = await prisma.paymentException.findUnique({
        where: { id },
        select: { personId: true, processId: true, shopifyOrderId: true },
    });
    if (!exception) return false; // the update below 409s

    const subjects: GrantSubject[] = [];
    const personIds: (number | null)[] = [exception.personId];
    if (exception.processId !== null) {
        const process = await prisma.orgMembershipProcess.findUnique({
            where: { id: exception.processId },
            select: { orgMembership: { select: { householdId: true } }, subjectPersonId: true },
        });
        if (process?.orgMembership) subjects.push({ householdId: process.orgMembership.householdId });
        personIds.push(process?.subjectPersonId ?? null);
    }
    if (exception.shopifyOrderId !== null) {
        let orders: MirrorOrder[];
        try {
            orders = await ordersByLegacyIds([exception.shopifyOrderId]);
        } catch (error) {
            logger.error("Failed to read payer for payment exception conflict check:", error);
            return 'mirror-unavailable';
        }
        const order = orders[0];
        if (order?.customerEmail) subjects.push({ email: order.customerEmail });
        // A program exception records one person; the order may name several children.
        if (order) personIds.push(...orderAccountIds(order));
    }
    for (const personId of new Set(personIds)) {
        if (personId === null) continue;
        subjects.push(...(await mergeChainSubjects(personId)));
    }

    const attempt = { table: "PaymentException" as const, attempted };
    for (const subject of subjects) {
        const refusal = await findSelfGrantRefusal(prisma, actorId, subject, attempt);
        if (refusal) {
            await recordSelfGrantRefusal(prisma, refusal);
            return true;
        }
    }
    return false;
}

function orderAccountIds(order: MirrorOrder): number[] {
    return parseCheckinAccountIds(orderAttr(order, "CheckMeIn_Account_ID") ?? "");
}

/** The person plus every record it was merged into, so a merged-away id still resolves to its survivor's household. */
async function mergeChainSubjects(personId: number): Promise<GrantSubject[]> {
    const { chain } = await walkMergeChain(personId);
    return chain.map((step) => ({ personId: step.id, householdId: step.person?.householdId ?? null }));
}
