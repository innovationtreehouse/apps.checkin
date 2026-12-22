import prisma from "@/lib/prisma";
import { orgToday } from "@/lib/appSettings";
import { handler } from "@/security/handler";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { birthCutoff, memberYearStarts } from "@/lib/programYear";
import { runningInstanceWhere, runningProgramWhere } from "@/lib/membership/positionHolders";
import { IN_LIVE_HOUSEHOLD } from "@/lib/household/archived";

export const dynamic = "force-dynamic";

/**
 * Board-only, read-only roster of the org's non-lead household members who are 18
 * or older as of a member-year start — the current one and the next, so the board
 * can see both who is already an adult this year and who ages in on the coming
 * boundary. Age is judged as-of each boundary, never as-of today.
 *
 * Household leads are excluded: this is the "child of the signer turns 18" list,
 * and a lead is the signer. A person's programs ride along per row rather than
 * scoping the query — students in non-member households belong on the roster too,
 * and the view differentiates them instead of dropping them. A place counts until
 * its program is marked finished; a job (volunteer, leader, administrator or run
 * leader) counts until the end date, by the compliance page's definition.
 *
 * People with no DOB and no 25+ declaration ride along with a null dateOfBirth.
 * The page puts those recorded as adults (ageToCome) in the table without an age,
 * and names the rest in a note, because they could be turning 18.
 *
 * Ships the classified INPUTS (dateOfBirth + the year boundary) and lets the page
 * derive both as-of ages: the stripper drops ad-hoc computed fields, so an
 * `ageAtNext` on the row would never reach the wire.
 */
export const GET = handler('GET /api/membership-audit/turning-18', async () => {
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 } });
    // No configured boundary means there is no member year to judge against; the
    // page says so rather than rendering an age nobody chose the basis for.
    if (!settings?.orgMembershipYearBoundary) return { BoardSettings: settings, Person: [] };

    const today = await orgToday();
    const runningProgram = runningProgramWhere(today);
    const { next } = memberYearStarts(settings.orgMembershipYearBoundary, today);

    const people = await prisma.person.findMany({
        where: {
            isHouseholdLead: false,
            ...IN_LIVE_HOUSEHOLD,
            OR: [
                // 18 by the NEXT boundary is the superset — anyone already 18 at the
                // current one clears it too, and the two rendered ages tell them apart.
                { dateOfBirth: { lte: birthCutoff(next) } },
                // No DOB and no 25+ declaration is age UNKNOWN, not age 26+ (the purge
                // that strips a DOB always sets isDeclaredAdult). NULL never satisfies
                // the cutoff, so without this arm a 17-year-old with no birthdate on
                // file — exactly who this roster is for — would be silently absent.
                { dateOfBirth: null, isDeclaredAdult: false },
            ],
        },
        select: {
            id: true,
            name: true,
            dateOfBirth: true,
            ageToCome: true,
            household: { select: { id: true, name: true } },
            programParticipants: {
                where: { program: { phase: { not: "FINISHED" } }, ...ENROLLED_PARTICIPANT },
                select: { program: { select: { id: true, name: true } } },
            },
            programVolunteers: {
                where: { program: runningProgram },
                select: { program: { select: { id: true, name: true } } },
            },
            programsLed: { where: runningProgram, select: { id: true, name: true } },
            programsAdministered: {
                where: { program: runningProgram },
                select: { program: { select: { id: true, name: true } } },
            },
            instancesLed: {
                where: runningInstanceWhere(today),
                select: { program: { select: { id: true, name: true } } },
            },
        },
        orderBy: { name: "asc" },
    });

    return { BoardSettings: settings, Person: people };
});
