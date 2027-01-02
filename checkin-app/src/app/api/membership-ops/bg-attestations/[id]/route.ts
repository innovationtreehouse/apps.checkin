import prisma from "@/lib/prisma";
import { lockPersonRows, lockProcessRows } from "@/lib/lockOrder";
import { refreshCheckGates } from "@/lib/membership/checkGate";
import { lockAndFindDeniedHousehold } from "@/lib/membership/householdStatus";
import { personBgOpen } from "@/lib/membership/lifecycle";
import { giveBackEndedCheck, ReviewError, reviewHouseholds, throwIfMoved } from "@/lib/membership/review";
import { REVIEW_ERROR_STATUS } from "@/lib/membership/reviewErrorStatus";
import { refuseSelfGrant, SELF_GRANT_REFUSAL_MESSAGE } from "@/lib/membership/selfGrantGuard";
import { settleAfterEvent } from "@/lib/membership/settleHouseholdBg";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { ApiResponseError, handler, badRequest, forbidden, notFound, unauthorized } from "@/security/handler";

export const dynamic = "force-dynamic";

const REVIEW_SELECT = { status: true, orgMembershipId: true, subjectPersonId: true, requestedForHouseholdId: true } as const;

/**
 * DELETE /api/membership-ops/bg-attestations/[id] — cleanup for a
 * BackgroundCheckAttestation the participant-merge route refuses to carry
 * forward ("Both attested the same background check", lib/person/merge/plan.ts): the
 * same human reviewed under two Person identities, and nothing else removes
 * the duplicate. Body: { reason: string } (mandatory, non-empty). Who may call
 * it is the registry entry's grant.
 *
 * Leaves OrgMembershipProcess.status untouched. Deleting one of two rejections leaves
 * an open review undecided, so the check date they ended comes back; a rejection of the
 * caller's own household is therefore someone else's to delete. A closed review's
 * rejections hold no date, so deleting one changes none.
 */
export const DELETE = handler<{ id: string }>("DELETE /api/membership-ops/bg-attestations/[id]", async ({ req, auth, params }) => {
    if (auth.type !== "session") throw unauthorized();

    const id = Number(params.id);
    if (!Number.isInteger(id)) throw badRequest("Invalid attestation id");

    let body: { reason?: unknown };
    try {
        body = await req.json();
    } catch {
        throw badRequest("Invalid JSON");
    }
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!reason) throw badRequest("A reason is required");

    const rejection = await prisma.backgroundCheckAttestation.findFirst({ where: { id, result: "REJECT" }, select: { subjectPerson: { select: { id: true, householdId: true } } } });
    if (rejection?.subjectPerson) {
        const { id: personId, householdId } = rejection.subjectPerson;
        if (await refuseSelfGrant(prisma, auth.user.id, { personId, householdId }, { table: "Person", attempted: { removedRejection: id } })) throw forbidden(SELF_GRANT_REFUSAL_MESSAGE);
    }

    let restoredFor: number[] = [];
    try {
        restoredFor = await prisma.$transaction(async (tx) => {
            const attestation = await tx.backgroundCheckAttestation.findUnique({ where: { id }, include: { process: { select: REVIEW_SELECT } } });
            if (!attestation) throw notFound("Attestation not found.");
            const households = await reviewHouseholds(tx, attestation.process);

            // FOR UPDATE per attest()'s contract: without it a concurrent
            // attest()/boardResetReview() attestation-set mutation on the same
            // process could interleave with this delete (e.g. a second APPROVE
            // clearing the check off a row we're mid-removing).
            await lockAndFindDeniedHousehold(tx, households);
            await lockPersonRows(tx, [attestation.subjectPersonId]);
            await lockProcessRows(tx, [attestation.processId]);
            const review = await tx.orgMembershipProcess.findUniqueOrThrow({ where: { id: attestation.processId }, select: REVIEW_SELECT });
            await throwIfMoved(tx, review, attestation.process.subjectPersonId, households);

            const decisions = attestation.result === "REJECT" && personBgOpen.has({ status: review.status }) ? await tx.backgroundCheckAttestation.findMany({ where: { processId: attestation.processId }, select: { result: true } }) : [];
            await tx.backgroundCheckAttestation.delete({ where: { id } });
            const checkDateGivenBack = await giveBackEndedCheck(tx, attestation.processId, attestation.subjectPersonId, decisions);
            if (checkDateGivenBack) await refreshCheckGates(tx, households);
            await tx.auditLog.create({
                data: {
                    actorId: auth.user.id,
                    action: "DELETE",
                    tableName: "BackgroundCheckAttestation",
                    affectedEntityId: id,
                    secondaryAffectedEntity: attestation.processId,
                    oldData: {
                        processId: attestation.processId,
                        reviewerId: attestation.reviewerId,
                        subjectPersonId: attestation.subjectPersonId,
                        result: attestation.result,
                        note: attestation.note,
                        isMarkedVolunteerFamily: attestation.isMarkedVolunteerFamily,
                        createdAt: attestation.createdAt,
                    },
                    newData: { reason, ...(checkDateGivenBack ? { checkDateGivenBack } : {}) },
                },
            });
            return checkDateGivenBack ? households : [];
        });
    } catch (error) {
        if (error instanceof ReviewError) throw new ApiResponseError(REVIEW_ERROR_STATUS[error.code], error.message);
        // Concurrent double-delete of the same row: the loser's delete throws
        // P2025 (record to delete not found) — 404, not a 500.
        if (isPrismaError(error, "P2025")) throw notFound("Attestation not found.");
        throw error;
    }
    for (const householdId of restoredFor) await settleAfterEvent(householdId, "review");
    return {};
});
