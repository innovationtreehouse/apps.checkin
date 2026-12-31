import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { isTrustedAdultConflict } from "@/lib/trusted-adult/conflict";

/** The links in the board's review queue: a review awaiting the board or the subject, or expired. */
export const BOARD_QUEUE_WHERE = {
    household: { archivedAt: null },
    reviews: { some: { status: { in: ["PENDING_BOARD_REVIEW", "PENDING_SUBJECT_ACTION", "EXPIRED"] } } },
} satisfies Prisma.TrustedAdultWhereInput;

export type BoardList = "queue" | "decided";

/** The list a `?list=` value names: the queue when absent, null when it names none. */
export function parseBoardList(value: string | null): BoardList | null {
    if (value === null) return "queue";
    return value === "decided" ? value : null;
}

/**
 * The links whose latest review the board approved or denied. A link the queue holds, such as
 * one renewed after an earlier approval expired, is left out, so no link is in both lists.
 */
async function decidedWhere() {
    const settled = {
        household: { archivedAt: null },
        reviews: { some: { status: { in: ["APPROVED", "DENIED"] } }, none: BOARD_QUEUE_WHERE.reviews.some },
    } satisfies Prisma.TrustedAdultWhereInput;
    // Prisma can't filter on the latest review, and an older denial can sit under a withdrawn one.
    const links = await prisma.trustedAdult.findMany({
        where: settled,
        select: { id: true, reviews: { orderBy: { id: "desc" }, take: 1, select: { status: true } } },
    });
    const decided = links.filter(({ reviews: [latest] }) => latest?.status === "APPROVED" || latest?.status === "DENIED");
    return { ...settled, id: { in: decided.map((ta) => ta.id) } } satisfies Prisma.TrustedAdultWhereInput;
}

/** The links in one of the board's lists. */
export async function boardListWhere(list: BoardList): Promise<Prisma.TrustedAdultWhereInput> {
    return list === "decided" ? decidedWhere() : BOARD_QUEUE_WHERE;
}

/**
 * For each link in one of the board's lists, whether the conflict rule bars the
 * viewer from deciding its latest review. Reads the viewer's household contacts
 * here, so the page never needs them.
 */
export async function viewerConflicts(viewerId: number, list: BoardList): Promise<{ trustedAdultId: number; conflict: boolean }[]> {
    const where = await boardListWhere(list);
    const [viewer, links] = await Promise.all([
        prisma.person.findUnique({
            where: { id: viewerId },
            select: { householdId: true, household: { select: { householdMembers: { select: { email: true, phone: true } } } } },
        }),
        prisma.trustedAdult.findMany({
            where,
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
