import prisma from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { isMembershipFeeSettledThrough, programCoverageDate } from "@/lib/orgMembership";
import type { ByHandColumns } from "@/lib/programs/enrollmentCommands";
import { isFreeAtMemberPrice } from "@/lib/programs/freePlace";
import { householdPaymentViewer } from "@/lib/programs/paymentVisibility";

/**
 * What marks an active place as claimed at a $0 member price, read from the place and never from today's
 * price. The payment columns are checked beside the mark because a server on the previous
 * release does not clear it.
 */
export const ZERO_PRICE_PLACE = {
    claimedAtZeroPrice: true, enrollmentBasis: "COMP", shopifyOrderId: null, wasOrgMemberAtApproval: null,
} as const satisfies Prisma.ProgramParticipantWhereInput;

/** The people in the viewer's household whose $0 place on this program the viewer may give up; none unless an adult lead. */
export async function zeroPricePlacesFor(programId: number, viewerId: number): Promise<number[]> {
    const viewer = await householdPaymentViewer(viewerId);
    if (!viewer) return [];
    const rows = await prisma.programParticipant.findMany({
        where: { programId, status: "ACTIVE", person: { householdId: viewer.householdId }, ...ZERO_PRICE_PLACE },
        select: { personId: true },
    });
    return rows.map((r) => r.personId);
}

/** Whether this person's household gets the program's member price: its membership fee is settled through the program's coverage date. */
export async function getsMemberPrice(program: { endAt: Date; appliesToYear: number }, personId: number): Promise<boolean> {
    return isMembershipFeeSettledThrough(personId, await programCoverageDate(program));
}

/** Whether this person owes nothing on a priced program: the member price is $0 and their household gets it. */
export async function isMemberPlaceFree(
    program: { endAt: Date; appliesToYear: number; orgMemberPriceCents: number | null; nonOrgMemberPriceCents: number | null },
    personId: number,
): Promise<boolean> {
    return isFreeAtMemberPrice(program) && getsMemberPrice(program, personId);
}

/**
 * What a $0 member place records, and its stock change. With no store sale to take
 * its seat, a capped program's seat comes off sale here; the stamp puts it back when
 * the place is removed.
 */
export function memberPlaceSeat(program: { maxParticipants: number | null }): { columns: ByHandColumns; delta: number } {
    const capped = program.maxParticipants !== null;
    return {
        columns: { pendingSince: null, enrollmentBasis: "COMP", claimedAtZeroPrice: true, ...(capped && { seatTakenWithoutSaleAt: new Date() }) },
        delta: capped ? -1 : 0,
    };
}
