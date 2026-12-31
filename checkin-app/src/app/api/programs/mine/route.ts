import { logger, logBackendError } from "@/lib/logger";
import type { Session } from "next-auth";
import { handler, unauthorized, ApiResponseError } from "@/security/handler";
import prisma from "@/lib/prisma";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { activityMembers } from "@/lib/household/activityMembers";
import { householdPaymentViewer, seesHouseholdPaymentStatus } from "@/lib/programs/paymentVisibility";

export const GET = handler('GET /api/programs/mine', async ({ auth }) => {
    if (auth.type !== 'session') throw unauthorized();
    // activityMembers only reads session.user; reconstruct the minimal shape from auth.user.
    const session = { user: auth.user } as unknown as Session;

    try {
        // Self, or every household member when the session is a household lead.
        const householdMembers = await activityMembers(session);
        const householdMemberIds = householdMembers.map(m => m.id);

        const rows = await prisma.programParticipant.findMany({
            where: { personId: { in: householdMemberIds }, ...ENROLLED_PARTICIPANT },
            select: {
                programId: true,
                personId: true,
                status: true,
                feeHelpRequest: true,
                person: { select: { id: true, name: true } },
                program: {
                    select: { id: true, name: true, startAt: true, endAt: true }
                }
            },
            orderBy: { program: { startAt: "asc" } }
        });
        const enrollments = rows.map(({ feeHelpRequest, ...row }) => ({ ...row, isPaymentPlanRequested: feeHelpRequest === "OPEN" }));

        const viewer = await householdPaymentViewer(auth.user.id);
        if (seesHouseholdPaymentStatus(viewer)) return { MyProgramEnrollment: enrollments };
        // A reservation owes nothing, so its status says nothing about payment. Any other
        // status goes only to the person whose place it is, if they are a known adult.
        return {
            MyProgramEnrollment: enrollments.map(({ programId, personId, person, program, status }) => ({
                programId, personId, person, program, ...((status === "RESERVED" || (viewer && personId === auth.user.id)) && { status }),
            })),
        };
    } catch (error) {
        logger.error("Failed to fetch user programs:", error);
        await logBackendError(error, "GET /api/programs/mine");
        throw new ApiResponseError(500, "Failed to fetch programs");
    }
});
