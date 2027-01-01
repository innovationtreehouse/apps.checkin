import { NextRequest, NextResponse } from "next/server";
import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import type { PaymentExceptionStatus, Prisma } from "@/generated/prisma/client";
import { recordSelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { ordersByLegacyIds, type MirrorOrder } from "@/lib/shopifyRead/client";
import { ownHouseholdCheck, PROBLEM_PROCESS_SELECT } from "@/lib/finance/ownHouseholdProblem";
import { OWN_HOUSEHOLD_PROBLEM_MESSAGE } from "@/lib/finance/ownHouseholdProblemMessage";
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
                return apiError(OWN_HOUSEHOLD_PROBLEM_MESSAGE, 403);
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
 * Whether the own-household rule bars the actor from the exception, by
 * `ownHouseholdCheck`; a refusal is audited. Fails closed when the order's payer
 * can't be read.
 */
async function exceptionConflict(id: number, actorId: number, attempted: Prisma.InputJsonObject): Promise<boolean | 'mirror-unavailable'> {
    const exception = await prisma.paymentException.findUnique({
        where: { id },
        select: { personId: true, processId: true, shopifyOrderId: true },
    });
    if (!exception) return false; // the update below 409s

    const process = exception.processId === null
        ? null
        : await prisma.orgMembershipProcess.findUnique({ where: { id: exception.processId }, select: PROBLEM_PROCESS_SELECT });
    let order: MirrorOrder | null = null;
    if (exception.shopifyOrderId !== null) {
        try {
            order = (await ordersByLegacyIds([exception.shopifyOrderId]))[0] ?? null;
        } catch (error) {
            logger.error("Failed to read payer for payment exception conflict check:", error);
            return 'mirror-unavailable';
        }
    }

    const problem = { personId: exception.personId, process, order };
    const check = await ownHouseholdCheck(actorId, [problem], attempted);
    const { refusal } = await check(problem);
    if (refusal) await recordSelfGrantRefusal(prisma, refusal);
    return refusal !== null;
}
