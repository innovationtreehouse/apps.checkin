import type { AgreementDocument } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { resolveDisplayTimezone } from "@/lib/appSettings";
import { formatDate } from "@/lib/time";

/** Days a signer has before the Zoho request expires; the request is created with this expiry. */
export const CONTRACT_EXPIRATION_DAYS = 15;

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRY_MS = CONTRACT_EXPIRATION_DAYS * DAY_MS;

const DOCUMENT_LABEL: Record<AgreementDocument, string> = {
    MEMBERSHIP: "Membership agreement",
    KEY_VOLUNTEER: "Key volunteer agreement",
};

/**
 * From the start of the last nightly run that completed, which reached this check, to the
 * start of this one; the last 24 hours when none is recorded. A run that crashed earlier
 * leaves its night to the next run, so consecutive windows meet end to end.
 */
async function sinceLastCompletedRun(runStartedAt: Date): Promise<{ from: Date; to: Date }> {
    const previous = await prisma.cronRunLog.findFirst({
        where: { job: "nightly", success: true, startedAt: { lt: runStartedAt } },
        orderBy: { startedAt: "desc" },
        select: { startedAt: true },
    });
    return { from: previous?.startedAt ?? new Date(runStartedAt.getTime() - DAY_MS), to: runStartedAt };
}

/**
 * A Board line for each open, unsigned request sent from the app whose expiry falls in the
 * window ending at `runStartedAt`, so each request is listed on the one night it crosses.
 * Names the addressee by name and id only.
 */
export async function unsignedRequestLines(runStartedAt: Date): Promise<{ text: string; board: true }[]> {
    const { from, to } = await sinceLastCompletedRun(runStartedAt);
    const [requests, timeZone] = await Promise.all([
        prisma.signingRequest.findMany({
            where: {
                zohoEnvelopeId: { not: null },
                zohoActionId: { not: null },
                contractSignedAt: null,
                archivedAt: null,
                zohoClaimedAt: { gt: new Date(from.getTime() - EXPIRY_MS), lte: new Date(to.getTime() - EXPIRY_MS) },
            },
            orderBy: { zohoClaimedAt: "asc" },
            select: { id: true, document: true, zohoClaimedAt: true, claimedBy: { select: { id: true, name: true } } },
        }),
        resolveDisplayTimezone(),
    ]);
    return requests.map((r) => {
        const addressee = r.claimedBy ? `${r.claimedBy.name} (person ${r.claimedBy.id})` : `signing request ${r.id}`;
        const sent = formatDate(r.zohoClaimedAt, { timeZone, dateStyle: "medium" });
        return { text: `${DOCUMENT_LABEL[r.document]} request to ${addressee} sent ${sent} has gone ${CONTRACT_EXPIRATION_DAYS} days unsigned`, board: true };
    });
}
