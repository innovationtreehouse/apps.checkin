import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { isTrustedAdultConflict } from "@/lib/trusted-adult/conflict";

/** The links in the board's review queue: a review awaiting the board or the subject, or expired. */
export const BOARD_QUEUE_WHERE = {
    household: { archivedAt: null },
    reviews: { some: { status: { in: ["PENDING_BOARD_REVIEW", "PENDING_SUBJECT_ACTION", "EXPIRED"] } } },
} satisfies Prisma.TrustedAdultWhereInput;

/**
 * For each link in the board's queue, whether the conflict rule bars the viewer
 * from deciding its latest review. Reads the viewer's household contacts here,
 * so the page never needs them.
 */
export async function viewerConflicts(viewerId: number): Promise<{ trustedAdultId: number; conflict: boolean }[]> {
    const [viewer, links] = await Promise.all([
        prisma.person.findUnique({
            where: { id: viewerId },
            select: { householdId: true, household: { select: { householdMembers: { select: { email: true, phone: true } } } } },
        }),
        prisma.trustedAdult.findMany({
            where: BOARD_QUEUE_WHERE,
            select: {
                id: true,
                householdId: true,
                trustedAdultPersonId: true,
                trustedAdultEmail: true,
                trustedAdultPhone: true,
                trustedAdultPerson: { select: { householdId: true } },
                reviews: { orderBy: { id: "desc" }, take: 1, select: { proposedEmail: true, proposedPhone: true } },
            },
        }),
    ]);
    const contacts = viewer?.household?.householdMembers ?? [];
    return links.map((ta) => {
        const latest = ta.reviews[0];
        return {
            trustedAdultId: ta.id,
            conflict: isTrustedAdultConflict({
                actorParticipantId: viewerId,
                actorHouseholdId: viewer?.householdId,
                actorHouseholdContacts: contacts,
                taHouseholdId: ta.householdId,
                adult: {
                    personId: ta.trustedAdultPersonId,
                    personHouseholdId: ta.trustedAdultPerson?.householdId,
                    email: ta.trustedAdultEmail,
                    phone: ta.trustedAdultPhone,
                },
                proposed: latest ? { email: latest.proposedEmail, phone: latest.proposedPhone } : null,
            }),
        };
    });
}
