import type { AgreementDocument } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { resolveDisplayTimezone } from "@/lib/appSettings";
import { formatDate } from "@/lib/time";

/** Days a signer has before the Zoho request expires; the request is created with this expiry. */
export const CONTRACT_EXPIRATION_DAYS = 15;

const EXPIRY_MS = CONTRACT_EXPIRATION_DAYS * 24 * 60 * 60 * 1000;

const DOCUMENT_LABEL: Record<AgreementDocument, string> = {
    MEMBERSHIP: "Membership agreement",
    KEY_VOLUNTEER: "Key volunteer agreement",
};

/**
 * A Board line for each open, unsigned request sent from the app whose expiry falls after
 * `from`, up to and including `to`. Consecutive nightly windows meet end to end, so each
 * request is listed on the one night it crosses. Names the addressee by name and id only.
 */
export async function unsignedRequestLines({ from, to }: { from: Date; to: Date }): Promise<{ text: string; board: true }[]> {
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
