import prisma from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import { MEMBERSHIP_FEE_SETTLED_PERSON_WHERE } from "@/lib/orgMembership";
import { handler, notFound } from "@/security/handler";
import { parseId } from "@checkin/component-kit";
import { toApiResponseError } from "@/lib/components/route";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { searchId } from "@/lib/searchId";
import { checkProgramAge } from "@/lib/programAge";
import { IN_LIVE_HOUSEHOLD } from "@/lib/household/archived";
import { ownHouseholdTest } from "@/lib/conflictOfInterest";

// Admission + field stripping declared in src/security/registry.ts under
// 'GET /api/programs/[id]/eligible-participants'. A staff directory SEARCH for
// people NOT yet in the program; it returns names only (no contact or age data,
// youth included), and matches on name or id, never email. The age check runs
// here so the picker can warn without a date of birth leaving the server, and the
// household check so it can say who the viewer may not add without a household id leaving.
export const GET = handler<{ id: string }>('GET /api/programs/[id]/eligible-participants', async ({ req, auth, params }) => {
    let programId: number;
    try {
        programId = parseId(params.id, "program ID");
    } catch (error) {
        throw toApiResponseError(error);
    }

    const currentProgram = await prisma.program.findUnique({ where: { id: programId } });
    if (!currentProgram) throw notFound('Program not found');

    // new URL(req.url) (not req.nextUrl) so the handler works on a plain Request too.
    const q = new URL(req.url).searchParams.get("q") || "";

    const andClauses: Prisma.PersonWhereInput[] = [
        IN_LIVE_HOUSEHOLD,
        {
            NOT: {
                OR: [
                    // A withdrawn person can be enrolled again: re-enrolment reactivates their row.
                    { programParticipants: { some: { programId, ...ENROLLED_PARTICIPANT } } },
                    { programVolunteers: { some: { programId } } }
                ]
            }
        }
    ];

    if (q) {
        // A bare number is also an id lookup, OR'd with the text match — the
        // participant tables print the id column.
        const idQuery = searchId(q);
        andClauses.push({
            OR: [
                { name: { contains: q, mode: 'insensitive' } },
                ...(idQuery !== null ? [{ id: idQuery }] : []),
            ]
        });
    }

    // A household whose membership fee is paid and whose background check is still with the
    // board is eligible for members-only programs — same rule as the catalog,
    // detail, and enrollment gates.
    if (currentProgram.orgMemberOnly) {
        andClauses.push(MEMBERSHIP_FEE_SETTLED_PERSON_WHERE);
    }

    const isOwnHousehold = await ownHouseholdTest(prisma, auth.type === 'session' ? auth.user.id : undefined);
    const members = await prisma.person.findMany({
        where: { AND: andClauses },
        select: { id: true, name: true, householdId: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true },
        orderBy: { name: 'asc' },
        take: 50
    });

    const bounds = { minAge: currentProgram.minAge, maxAge: currentProgram.maxAge, asOf: currentProgram.startAt };
    return {
        EligibleCandidate: members.map(({ id, name, householdId, ...age }) => {
            const fit = checkProgramAge(age, bounds);
            return { id, name, ageWarning: fit.ok ? null : fit.label, ownHousehold: isOwnHousehold({ id, householdId }) };
        }),
    };
});
