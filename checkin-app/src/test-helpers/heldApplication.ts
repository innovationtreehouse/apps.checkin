import type { PrismaClient } from "@/generated/prisma/client";
import { applicationTracks } from "@/test-helpers/applicationTracks";

/**
 * Leaves an open household application as a stored row held by check reviews stands:
 * BLOCKED, its audit row naming the reviews that blocked it and the step it was blocked
 * from. Pass `fixtureClient`.
 */
export async function holdApplication(client: Pick<PrismaClient, "$transaction">, id: number, blockingReviewIds: number[]): Promise<void> {
    await client.$transaction(async (tx) => {
        const { kind, status } = await tx.orgMembershipProcess.findUniqueOrThrow({ where: { id }, select: { kind: true, status: true } });
        const held = applicationTracks(kind, "BLOCKED");
        await tx.orgMembershipProcess.update({ where: { id }, data: { ...held, isPaymentPlanRequested: false } });
        await tx.auditLog.create({
            data: {
                actorId: 0, action: "EDIT", tableName: "OrgMembershipProcess", affectedEntityId: id,
                oldData: { status }, newData: { status: "BLOCKED", reason: "check review rejected", blockingReviewIds },
            },
        });
    });
}
