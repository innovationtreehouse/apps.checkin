import type { DbClient } from "@/lib/db-client";
import { isRecheckPolicySet } from "@/lib/membership/bgRecheckPolicy";
import { bgFreshThreshold, personBgVerdict } from "@/lib/membership/personBgCheck";
import { bgObligatedWhere } from "@/lib/person/filters";
import { membershipYearOf, membershipYearStart, monthsBefore } from "@/lib/programYear";

/** How many months before the next membership year the Problems page warns of lapsing checks. */
export const LAPSE_WARNING_MONTHS = 3;

export type UpcomingLapseRow = {
    personId: number;
    name: string;
    householdId: number;
    lastBackgroundCheck: string;
    lapsesOn: string;
};

/** The check-obligated adults whose check counts today and not at `boundary`, or why there is no list. */
export type UpcomingLapses =
    | { policySet: false }
    | { policySet: true; boundary: string; people: UpcomingLapseRow[] };

/** The boundary that opens the membership year after the one `today` is in. */
export function nextYearStart(boundary: Date, today: Date): Date {
    return membershipYearStart(boundary, membershipYearOf(boundary, today) + 1);
}

/** Whether `today` is in the Problems page's warning window before `nextStart`. */
export function inLapseWarningWindow(today: Date, nextStart: Date): boolean {
    return today >= monthsBefore(nextStart, LAPSE_WARNING_MONTHS) && today < nextStart;
}

/**
 * The upcoming-lapses list, read as of the org's calendar day `today`. A check counts for a
 * whole membership year when it is valid at that year's start, so each one lapses on the
 * next year's first day.
 */
export async function upcomingCheckLapses(
    db: DbClient,
    settings: { orgMembershipYearBoundary: Date | null; bgRecheckMonths: number } | null,
    today: Date,
): Promise<UpcomingLapses> {
    const boundary = settings?.orgMembershipYearBoundary ?? null;
    const recheckMonths = settings?.bgRecheckMonths;
    if (!boundary || !isRecheckPolicySet(recheckMonths)) return { policySet: false };
    const nextStart = nextYearStart(boundary, today);
    const thisYearThreshold = bgFreshThreshold(membershipYearStart(boundary, membershipYearOf(boundary, today)), recheckMonths);
    const nextYearThreshold = bgFreshThreshold(nextStart, recheckMonths);
    const candidates = await db.person.findMany({
        where: { ...bgObligatedWhere(today), lastBackgroundCheck: { not: null } },
        select: { id: true, name: true, householdId: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, lastBackgroundCheck: true },
        orderBy: { name: "asc" },
    });
    const people = candidates.flatMap((p) => {
        const lapses = personBgVerdict(p, today, thisYearThreshold) === "FRESH" && personBgVerdict(p, nextStart, nextYearThreshold) !== "FRESH";
        if (!lapses || !p.lastBackgroundCheck) return [];
        return [{
            personId: p.id,
            name: p.name || `Person #${p.id}`,
            householdId: p.householdId,
            lastBackgroundCheck: p.lastBackgroundCheck.toISOString(),
            lapsesOn: nextStart.toISOString(),
        }];
    });
    return { policySet: true, boundary: nextStart.toISOString(), people };
}
