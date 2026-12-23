import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { handler, ApiResponseError, badRequest, notFound, unauthorized } from "@/security/handler";
import { bodyIdField } from "@/security/access-resolvers";
import { resolveScholarshipRecipients, enqueueReviewTeam, enqueueScholarshipAck } from "@/lib/scholarshipEmails";
import { deliverOutbox } from "@/lib/emailOutbox";
import type { DbClient } from "@/lib/db-client";
import { config } from "@/lib/config";
import { fromWhere, householdYear } from "@/lib/membership/lifecycle";
import { ScholarshipRequestKind } from "@/generated/prisma/client";
import { scholarshipRequestKindLabel } from "@/lib/scholarshipRequestKind";
import { changePlanRequestKind, openPlanRequest } from "@/lib/membership/paymentRows";

const KINDS: readonly unknown[] = Object.values(ScholarshipRequestKind);
const isScholarshipRequestKind = (value: unknown): value is ScholarshipRequestKind => KINDS.includes(value);

const SUCCESS = { PaymentPlanRequestResult: { success: true } };

// The registry gate admits only a lead of the household of the body's processId.
export const POST = handler("POST /api/membership/request-payment-plan", async ({ req, auth }) => {
    if (auth.type !== 'session') throw unauthorized();

    try {
        const body = await req.json().catch(() => null);
        if (!body || typeof body !== "object") throw badRequest("Invalid JSON");
        const processId = bodyIdField(body, "processId");
        if (processId === null) throw badRequest("processId is required");

        // An absent kind records as null rather than 400 — a stale tab mid-deploy
        // still gets its request in. A present-but-wrong one is a client bug.
        const rawKind: unknown = body.kind;
        if (rawKind !== undefined && rawKind !== null && !isScholarshipRequestKind(rawKind)) {
            throw badRequest("kind must be SCHOLARSHIP, PAYMENT_PLAN or UNSURE");
        }
        const kind = isScholarshipRequestKind(rawKind) ? rawKind : null;

        const process = await prisma.orgMembershipProcess.findUnique({
            where: { id: processId },
            include: { orgMembership: { include: { household: { select: { id: true } } } } },
        });

        if (!process || !process.orgMembership?.household) {
            // orgMembership is null only for a PERSON_BG process, which has no membership fee to
            // plan, and household is null for an archived one — treat both as not-found.
            throw notFound("Membership application not found");
        }

        if (process.status !== 'PENDING_PAYMENT') {
            throw new ApiResponseError(409, "This application is not awaiting payment");
        }

        const base = config.baseUrl();
        const householdId = process.orgMembership.householdId;
        const notifyReview = (db: DbClient) => enqueueReviewTeam(
            db,
            "scholarship.membershipReview",
            { householdId: String(householdId), requestKind: scholarshipRequestKindLabel(kind), actionLink: `${base}/finance-ops/membership-payment-plan` },
        );

        // Responses carry only success: the process row holds @sensitivity:internal zoho and shopify ids.
        if (process.isPaymentPlanRequested) {
            // A repeat with a new kind corrects the kind and tells the review team; anything else changes nothing.
            if (!kind || kind === process.scholarshipRequestKind) return SUCCESS;
            // Compare-and-set on the stored kind, so of two concurrent corrections only one notifies.
            const emails = await prisma.$transaction(async (tx) => {
                const corrected = await tx.orgMembershipProcess.updateMany({
                    where: { id: processId, ...fromWhere('PENDING_PAYMENT'), isPaymentPlanRequested: true, scholarshipRequestKind: process.scholarshipRequestKind },
                    data: { scholarshipRequestKind: kind },
                });
                if (corrected.count === 0) return [];
                await changePlanRequestKind(tx, processId, kind);
                return notifyReview(tx);
            });
            await deliverOutbox(emails);
            return SUCCESS;
        }

        // The request is for the application's own year; approval certifies that year.
        const paymentPlanYear = householdYear(process);

        const recipients = await resolveScholarshipRecipients(householdId);
        // Compare-and-set on the flag, so of two concurrent submits only one writes the emails.
        const emails = await prisma.$transaction(async (tx) => {
            const flipped = await tx.orgMembershipProcess.updateMany({
                where: { id: processId, ...fromWhere('PENDING_PAYMENT'), isPaymentPlanRequested: false },
                data: { isPaymentPlanRequested: true, paymentPlanYear, ...(kind ? { scholarshipRequestKind: kind } : {}) },
            });
            if (flipped.count === 0) return [];
            // An absent kind leaves the application's stored kind, so the request copies that.
            await openPlanRequest(tx, { processId, kind: kind ?? process.scholarshipRequestKind, year: paymentPlanYear, requestedById: auth.user.id, requestedAt: new Date() });
            return [
                ...(await notifyReview(tx)),
                ...(await enqueueScholarshipAck(tx, recipients, "scholarship.ackMembership", {}, `the leads of household #${householdId}`)),
            ];
        });
        await deliverOutbox(emails);

        return SUCCESS;
    } catch (error) {
        if (error instanceof ApiResponseError) throw error;
        logger.error("Membership payment plan request error:", error);
        await logBackendError(error, "POST /api/membership/request-payment-plan");
        throw new ApiResponseError(500, "Failed to request payment plan");
    }
});
