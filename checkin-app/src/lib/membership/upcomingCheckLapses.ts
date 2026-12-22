import type { DbClient } from "@/lib/db-client";
import { isRecheckPolicySet } from "@/lib/membership/bgRecheckPolicy";
import { bgFreshThreshold, personBgVerdict } from "@/lib/membership/personBgCheck";
import { bgObligatedWhere } from "@/lib/person/filters";
import type { AgeFacts } from "@/lib/programAge";
import { membershipYearOf, membershipYearStart, monthsBefore } from "@/lib/programYear";

/** How many months before the next membership year the Problems page warns of lapsing checks. */
export const LAPSE_WARNING_MONTHS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

type CheckedPerson = AgeFacts & { lastBackgroundCheck: Date | null };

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

const isFreshOn = (person: CheckedPerson, day: Date, recheckMonths: number) =>
    personBgVerdict(person, day, bgFreshThreshold(day, recheckMonths)) === "FRESH";

/**
 * The first day after `today` on which this person's check stops counting, when its check counts
 * today and no longer counts at `nextStart`; otherwise null.
 */
export function checkLapseDay(person: CheckedPerson, today: Date, nextStart: Date, recheckMonths: number): Date | null {
    if (!isFreshOn(person, today, recheckMonths) || isFreshOn(person, nextStart, recheckMonths)) return null;
    for (let t = today.getTime() + DAY_MS; t < nextStart.getTime(); t += DAY_MS) {
        if (!isFreshOn(person, new Date(t), recheckMonths)) return new Date(t);
    }
    return nextStart;
}

/** The upcoming-lapses list, read as of the org's calendar day `today`. */
export async function upcomingCheckLapses(
    db: DbClient,
    settings: { orgMembershipYearBoundary: Date | null; bgRecheckMonths: number } | null,
    today: Date,
): Promise<UpcomingLapses> {
    const boundary = settings?.orgMembershipYearBoundary ?? null;
    const recheckMonths = settings?.bgRecheckMonths;
    if (!boundary || !isRecheckPolicySet(recheckMonths)) return { policySet: false };
    const nextStart = nextYearStart(boundary, today);
    const candidates = await db.person.findMany({
        where: { ...bgObligatedWhere(today), lastBackgroundCheck: { not: null } },
        select: { id: true, name: true, householdId: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, lastBackgroundCheck: true },
        orderBy: { name: "asc" },
    });
    const people = candidates.flatMap((p) => {
        const lapsesOn = checkLapseDay(p, today, nextStart, recheckMonths);
        if (!lapsesOn || !p.lastBackgroundCheck) return [];
        return [{
            personId: p.id,
            name: p.name || `Person #${p.id}`,
            householdId: p.householdId,
            lastBackgroundCheck: p.lastBackgroundCheck.toISOString(),
            lapsesOn: lapsesOn.toISOString(),
        }];
    });
    return { policySet: true, boundary: nextStart.toISOString(), people };
}
