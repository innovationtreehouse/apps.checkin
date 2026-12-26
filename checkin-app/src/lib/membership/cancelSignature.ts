import prisma from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { personActor, recordAudit } from "@/lib/auditActor";
import { lockProcessRows } from "@/lib/lockOrder";
import { ExternalError, recallOrFindSigned } from "@/lib/membership/external";
import type { HouseholdStatus } from "@/lib/membership/householdStatus";
import { asHouseholdProcess, fromWhere } from "@/lib/membership/lifecycle";
import { closePlanRequest, lockOpenPlanRequests } from "@/lib/membership/paymentRows";
import { cancelSignatureRefusal, stepWithoutSignature, type SignedAgreement } from "@/lib/membership/rules/cancelSignature";
import { copySigningToRequests } from "@/lib/membership/signingRequestCopy";

const UNSIGNED = {
    contractSignedAt: null,
    signatureSource: null,
    agreementVersion: null,
    agreementSha256: null,
    zohoEnvelopeId: null,
    zohoActionId: null,
    zohoSignerPersonId: null,
};

function assertCancellable(agreement: SignedAgreement, household: HouseholdStatus | null) {
    const refusal = cancelSignatureRefusal(agreement, household);
    if (refusal) throw new ExternalError("wrong_phase", refusal);
}

/**
 * Board "cancel recorded signature": returns a household application whose agreement the
 * Board recorded as signed by hand to unsigned, at the agreement step, so the household
 * signs before it can pay. Leaving the payment step withdraws an open payment-plan request.
 * The conflict-of-interest check lives on the route, like the other board actions.
 *
 * A signing request sent before the Board recorded the signature is recalled first, so the
 * next lead to sign gets one addressed to them. One the household has signed at Zoho is a
 * signature the Board can't cancel.
 *
 * The locks are the ones a payment takes, in its order: of a cancel and a payment arriving
 * together, the later one reads what the earlier one wrote and changes nothing.
 *
 * A household re-sign that the signature closed stays closed: the application, unsigned
 * again, collects that signature.
 */
export async function cancelBoardSignature(processId: number, actorId: number, reason: string) {
    const process = await prisma.orgMembershipProcess.findUnique({ where: { id: processId }, include: { orgMembership: { select: { status: true } } } });
    if (!process) throw new ExternalError("not_found", "Application not found.");
    assertCancellable(process, process.orgMembership?.status ?? null);
    const { orgMembershipId } = asHouseholdProcess(process);

    if (process.zohoEnvelopeId && (await recallOrFindSigned(process.zohoEnvelopeId)) === "signed") {
        throw new ExternalError("wrong_phase", "The household has also signed this agreement through the e-signature service, so it stays signed.");
    }

    await prisma.$transaction(async (tx) => {
        const [membership] = await tx.$queryRaw<{ householdId: number; status: HouseholdStatus }[]>`SELECT "householdId", status FROM "OrgMembership" WHERE id = ${orgMembershipId} FOR UPDATE`;
        await lockProcessRows(tx, [processId]);
        await lockOpenPlanRequests(tx, processId);
        const locked = await tx.orgMembershipProcess.findUnique({ where: { id: processId } });
        if (!membership || !locked) throw new ExternalError("not_found", "Application not found.");
        assertCancellable(locked, membership.status);

        const now = new Date();
        const to = stepWithoutSignature(locked.status);
        const { count } = await tx.orgMembershipProcess.updateMany({
            // The signature and request read before the recall: a newer one is not the one the Board chose to cancel.
            where: { id: processId, ...fromWhere(locked.status), paidAt: null, signatureSource: "BOARD_RECORDED", contractSignedAt: process.contractSignedAt, zohoEnvelopeId: process.zohoEnvelopeId },
            data: { ...UNSIGNED, isPaymentPlanRequested: false, status: to, ...(to === locked.status ? {} : { stageEnteredAt: now }) },
        });
        if (count !== 1) throw new ExternalError("wrong_phase", "This application changed while you were looking at it. Reload and try again.");
        await closePlanRequest(tx, processId, "WITHDRAWN", { decidedBy: actorId, decidedAt: now, reason: null });
        await copySigningToRequests(tx, [processId]);
        await recordAudit(tx, personActor(actorId), {
            action: "EDIT",
            tableName: "OrgMembershipProcess",
            affectedEntityId: processId,
            secondaryAffectedEntity: membership.householdId,
            oldData: {
                status: locked.status,
                contractSignedAt: locked.contractSignedAt?.toISOString() ?? null,
                signatureSource: locked.signatureSource,
                agreementVersion: locked.agreementVersion,
                zohoEnvelopeId: locked.zohoEnvelopeId,
                zohoActionId: locked.zohoActionId,
                ...(locked.isPaymentPlanRequested ? { isPaymentPlanRequested: true } : {}),
            },
            newData: { ...UNSIGNED, status: to, action: "Board-recorded signature cancelled", reason, ...(locked.isPaymentPlanRequested ? { isPaymentPlanRequested: false } : {}) },
        });
    });
    logger.info(`Board cancelled the recorded signature on membership process ${processId}.`);
    return prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
}
