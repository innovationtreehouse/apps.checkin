import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { denyPaymentPlan } from "@/lib/programs/enrollmentCommands";

// Denies a pending scholarship / payment-plan request — the sibling of
// POST /api/finance-ops/payment-plans (approve).
// The participant stays PENDING and keeps their held seat (hold ledger): a
// denial performs NO Shopify operation — the seat stays out of Shopify's pool
// exactly as the application left it, so the applicant may still pay normally.
// A deny-time +1 would let the seat re-sell out from under a
// denied-but-not-withdrawn applicant. The hold is released, exactly once, by whichever of withdrawal /
// normal payment / grace-period expiry fires first (see
// docs/architecture/PROGRAM_CAPACITY_AND_SCHOLARSHIPS.md).
// A request whose hold failed has no seat to keep: denying it returns the row to
// an ordinary unpaid claim, and only the audit log records the denial.
// Finance decides a family's request; the route still refuses the decider's own household.
export const POST = withAuth(
    { roles: ['isFinance'] },
    async (req, auth) => {
        try {
            const body = await req.json();
            const programId = parseInt(body.programId, 10);
            const personId = parseInt(body.personId, 10);

            if (Number.isNaN(programId) || Number.isNaN(personId)) {
                return apiError("programId and personId are required", 400);
            }


            // Conflict of interest: mirrors approve — no actor may refuse their OWN
            // household's request either. No role bypasses this.
            const target = await prisma.person.findUnique({ where: { id: personId }, select: { householdId: true } });
            if (await hasHouseholdConflict(prisma, auth.user.id, target?.householdId)) {
                return apiError("You cannot refuse your own household's payment plan — someone outside your household must.", 403);
            }

            const deniedAt = new Date();

            // Scope to the pending request so refusing a non-pending/nonexistent
            // request is a no-op error, mirroring approve's guard. Transactional
            // true->false guard: a double-refuse (already false) 409s instead of
            // re-stamping paymentPlanDeniedAt.
            const denied = await prisma.$transaction((tx) => denyPaymentPlan(tx, { programId, personId }, auth.user.id, deniedAt));

            if (!denied) {
                return apiError("No pending payment-plan request", 409);
            }

            // Denial is deliberately silent — no automatic applicant email: the ack
            // at request time is the only automatic applicant email; the
            // Scholarship Review Team communicates decisions, including this one, manually.

            return NextResponse.json({ success: true });
        } catch (error) {
            logger.error("Failed to refuse payment plan:", error);
            return apiError("Failed to refuse payment plan", 500);
        }
    }
);
