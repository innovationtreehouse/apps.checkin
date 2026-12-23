import { NextResponse } from "next/server";
import { leadMembersWhere } from "@/lib/household/leads";
import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { orgToday } from "@/lib/appSettings";
import { withAuth } from "@/lib/auth";
import { handler } from "@/security/handler";
import { apiError } from "@/lib/api-response";
import { PAYMENT_ERROR_STATUS } from "@/lib/membership/paymentErrorStatus";
import { certifyPaymentPlan, PaymentError } from "@/lib/membership/payment";
import { liveMembershipYear } from "@/lib/membership/renewal";
import { fromWhere } from "@/lib/membership/lifecycle";

export const GET = handler('GET /api/finance-ops/membership-payment-plans', async () => {
    const requests = await prisma.orgMembershipProcess.findMany({
        // Queue read = the PENDING_PAYMENT from-state the POST acts on; status from the definition.
        where: {
            isPaymentPlanRequested: true,
            orgMembership: { household: { archivedAt: null } },
            ...fromWhere('PENDING_PAYMENT'),
        },
        // Selects stay narrow: finance holds everyones:pii here for the lead
        // emails, so any other pii column selected would reach them too.
        select: {
            id: true,
            stageEnteredAt: true,
            scholarshipRequestKind: true,
            paymentPlanYear: true,
            orgMembership: {
                select: {
                    id: true,
                    isVolunteerFamily: true,
                    household: {
                        select: {
                            id: true,
                            name: true,
                            householdMembers: {
                                where: leadMembersWhere(),
                                select: { id: true, name: true, email: true },
                            },
                        },
                    },
                },
            },
        },
        orderBy: {
            stageEnteredAt: 'asc',
        },
    });

    // Board and finance hold everyones:internal here, so BoardSettings stays this one column.
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    // A request with no stored year predates the column and is approved for the live year.
    const liveYear = liveMembershipYear(settings?.orgMembershipYearBoundary, await orgToday());
    return {
        OrgMembershipProcess: requests.map((r) => ({ ...r, paymentPlanYear: r.paymentPlanYear ?? liveYear })),
        BoardSettings: settings,
    };
});

// Finance decides a family's request; the route still refuses the decider's own household.
export const POST = withAuth(
    { roles: ['isFinance'] },
    async (req, auth) => {
        try {
            const body = await req.json().catch(() => null);
            if (!body || typeof body !== "object") return apiError("Invalid JSON", 400);
            const processId = parseInt(body.processId, 10);
            const reason = typeof body.reason === "string" ? body.reason.trim() : "";

            if (Number.isNaN(processId)) {
                return apiError("processId is required", 400);
            }
            if (!reason) {
                return apiError("A reason is required to certify a payment", 400);
            }

            // Certifies the plan and activates without a Shopify payment (holding for
            // background clearance if not yet cleared). Under the row lock it refuses a
            // request no longer open, and closes this one with its audit row.
            await certifyPaymentPlan(processId, auth.user.id, { reason, requireRequested: true });

            return NextResponse.json({ success: true });
        } catch (error) {
            if (error instanceof PaymentError) {
                return apiError(error.message, PAYMENT_ERROR_STATUS[error.code]);
            }
            logger.error("Failed to approve membership payment plan:", error);
            await logBackendError(error, "POST /api/finance-ops/membership-payment-plans");
            return apiError("Failed to approve payment plan", 500);
        }
    }
);
