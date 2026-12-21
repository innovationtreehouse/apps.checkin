import { isMembershipFeeSettledThrough, programCoverageDate } from "@/lib/orgMembership";
import type { ByHandColumns } from "@/lib/programs/enrollmentCommands";
import { isFreeAtMemberPrice } from "@/lib/programs/freePlace";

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
        columns: { pendingSince: null, enrollmentBasis: "COMP", ...(capped && { seatTakenWithoutSaleAt: new Date() }) },
        delta: capped ? -1 : 0,
    };
}
