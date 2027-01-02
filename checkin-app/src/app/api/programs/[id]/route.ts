import { NextRequest, NextResponse } from "next/server";
import { leadMembersWhere, personHouseholdHasAdultLead } from "@/lib/household/leads";
import { VALID_CONTACT_WHERE } from "@/lib/emergencyContacts/valid";
import { authenticateRequest } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { ApiResponseError, handler, notFound, badRequest, unauthorized } from "@/security/handler";
import { getRoute, type Role } from "@/security/core";
import { isActiveOrgMember, isMembershipFeeSettled, isMembershipFeeSettledThrough, programCoverageDate } from "@/lib/orgMembership";
import { parseId } from "@checkin/component-kit";
import { toApiResponseError } from "@/lib/components/route";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { adultPhoneOnly, emailWithheldParticipants, rosterHousehold, rosterPerson, withholdEmail } from "@/lib/person/leaderEmail";
import { householdPaymentViewer, seesHouseholdPaymentStatus } from "@/lib/programs/paymentVisibility";
import { zeroPricePlacesFor } from "@/lib/programs/memberPrice";
import { authorizeProgramEdit, updateProgram, type ProgramPatch, type ProgramRefusal } from "@/lib/programs/update";
import { DEADLINE_ACKNOWLEDGEMENT_CODE } from "@/lib/programs/reservationRules";
import { enrollmentClosedBy } from "@/lib/programs/saleState";
import { orgToday } from "@/lib/appSettings";
import { calculateAge } from "@/lib/time";
import { ownHouseholdTest } from "@/lib/conflictOfInterest";
import { peopleLackingCurrentCheck } from "@/lib/membership/positionCheck";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

// ORDER MATTERS: this export sits ABOVE getProgram so the routeAuthDrift
// guard attributes getProgram's edge-model reads to the nearest preceding
// exported METHOD (this GET) — moving it below silently un-attributes them.
// The registry stripper (security/stripper.ts) is a strict allowlist over each
// model's CLASSIFIED schema fields (see security/generated/classifications.ts,
// generated from /// @sensitivity comments) — it has no channel for a
// viewer-computed scalar that isn't a real Program column, and adding one
// would mean a schema change this feature doesn't get. So viewerIsMember /
// viewerMemberPricingEligible / viewerHasAdultLead / viewerZeroPricePlaces are computed AFTER the registry response comes
// back and merged on top, session callers only, as is enrollmentClosedBy for
// every caller — the registry envelope above
// (roster shaping, per-tier stripping) runs completely untouched first.
// startAt/endAt are 'public' tier, so they always ride in `body` regardless of
// caller privilege; re-authenticating here is the same cheap session read
// authenticateRequest always does, just called a second time.
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
    const res = await getProgram(req, ctx);
    if (res.status !== 200) return res;

    const body = withRosterAges((await res.json()) as ProgramBag);
    const today = await orgToday();
    const closure = { enrollmentClosedBy: closedBy(body, today) };

    const auth = await authenticateRequest(req);
    if (auth.type !== 'session') return NextResponse.json({ ...body, ...closure });

    const coverageDate = await programCoverageDate({
        endAt: new Date(body.endAt),
        appliesToYear: body.appliesToYear,
    });
    // viewerIsMember answers "is this household a Treehouse Member" (ACTIVE only);
    // viewerMemberPricingEligible answers the pricing question, which also covers a
    // paid household still awaiting background clearance. viewerHasAdultLead is false
    // while no lead of the viewer's household is a known adult, so nobody in it enrolls.
    // viewerZeroPricePlaces names the viewer's own household only, whatever role they hold here.
    const [viewerIsMember, viewerMemberPricingEligible, viewerHasAdultLead, viewerZeroPricePlaces] = await Promise.all([
        isActiveOrgMember(auth.user.id),
        isMembershipFeeSettledThrough(auth.user.id, coverageDate),
        personHouseholdHasAdultLead(prisma, auth.user.id, today),
        zeroPricePlacesFor(body.id, auth.user.id),
    ]);
    return NextResponse.json({ ...body, ...closure, viewerIsMember, viewerMemberPricingEligible, viewerHasAdultLead, viewerZeroPricePlaces });
}

type ProgramBody = {
    id: number;
    startAt: string; endAt: string; appliesToYear: number; offSaleAt: string | null;
    enrollmentStatus: 'OPEN' | 'CLOSED'; maxParticipants: number | null; _count?: { participants?: number };
};

type RosterAge = { personId: number; age?: number | null };
type StaffCheck = { personId: number; programId: number; bgCheckLapsed?: boolean; ownHousehold?: boolean };
type ProgramBag = {
    Program: ProgramBody & { participants?: { personId: number }[] };
    ProgramRosterAge: RosterAge[];
    ProgramReservationSetup: { remindersSaved: boolean; viewerAdministers: boolean };
    ProgramStaffCheck: StaffCheck[];
};

// Each roster row carries `age` only where the stripper kept it: null is an unknown date of birth.
// staffChecks lists only the entries whose flags the stripper kept for this caller.
function withRosterAges({ Program, ProgramRosterAge, ProgramReservationSetup, ProgramStaffCheck }: ProgramBag) {
    const { remindersSaved, viewerAdministers } = ProgramReservationSetup;
    const staffChecks = ProgramStaffCheck.filter(c => 'bgCheckLapsed' in c);
    return { ...withAges({ Program, ProgramRosterAge }), remindersSaved, viewerAdministers, staffChecks };
}

function withAges({ Program, ProgramRosterAge }: Pick<ProgramBag, 'Program' | 'ProgramRosterAge'>): ProgramBag['Program'] {
    const ages = new Map(ProgramRosterAge.filter(r => 'age' in r).map(r => [r.personId, r.age ?? null]));
    if (!Program.participants) return Program;
    return {
        ...Program,
        participants: Program.participants.map(p => ages.has(p.personId) ? { ...p, age: ages.get(p.personId) } : p),
    };
}

// saleEndedAt is internal-tier and absent here; the off-sale date alone decides, as the claim route does until the sweep runs.
function closedBy(body: ProgramBody, today: Date) {
    return enrollmentClosedBy({
        enrollmentStatus: body.enrollmentStatus,
        startAt: new Date(body.startAt),
        offSaleAt: body.offSaleAt ? new Date(body.offSaleAt) : null,
        saleEndedAt: null,
        maxParticipants: body.maxParticipants,
    }, body._count?.participants, today);
}

const ENDPOINT = 'GET /api/programs/[id]';

// The roster says who is enrolled, so only a view holding `roster` (staff, an enrolled household) fetches it.
function viewHoldsRoster(role: Role): boolean {
    return getRoute(ENDPOINT)?.orderedView.find(([r]) => r === role)?.[1].includes('roster') ?? false;
}

const getProgram = handler<{ id: string }>(ENDPOINT, async ({ auth, params, role }) => {
    let programId: number;
    try {
        programId = parseId(params.id, "program ID");
    } catch (error) {
        throw toApiResponseError(error);
    }

    // Explicit select, not include: whole rows would ship every pii/personal
    // column a lead mentor's view happens to grant (googleId, dateOfBirth,
    // allergies, the payment-plan flags) plus any column added later. The id /
    // programId / personId / householdId keys below are ROW_SCOPE_KEYs — drop
    // one and scopesHeld() fails closed and strips the row for the very roles
    // this route serves (see the emergencyContacts note).
    const [program, rosterBag] = await Promise.all([
        prisma.program.findUnique({
            where: { id: programId },
            select: {
                id: true,
                name: true,
                leadMentorId: true,
                startAt: true,
                endAt: true,
                appliesToYear: true,
                offSaleAt: true,
                phase: true,
                enrollmentStatus: true,
                orgMemberOnly: true,
                publiclyVisible: true,
                announceOnOpen: true,
                minAge: true,
                maxAge: true,
                maxParticipants: true,
                orgMemberPriceCents: true,
                nonOrgMemberPriceCents: true,
                shopifyProductId: true,
                shopifyVariantId: true,
                claimantShopifyVariantId: true,
                // Stock bookkeeping: internal, so only the Board's and sysadmins' views keep it.
                shopifyStockCarry: true,
                previousRunId: true,
                ongoing: true,
                reservationsEnabled: true,
                confirmationDeadline: true,
                confirmationReminderDays: true,
                confirmationRemindersSetAt: true,
                previousRun: { select: { id: true, name: true } },
                nextRun: { select: { id: true, name: true } },
                events: {
                    orderBy: { startAt: 'asc' },
                    select: {
                        id: true,
                        programId: true,
                        name: true,
                        startAt: true,
                        endAt: true,
                        attendanceConfirmedAt: true,
                    },
                },
                leadMentor: { select: { id: true, name: true, email: true } },
                // Spots remaining on the public catalog page: a count, never the rows.
                _count: { select: { participants: { where: ENROLLED_PARTICIPANT }, volunteers: true } },
            },
        }),
        viewHoldsRoster(role)
            ? prisma.program.findUnique({
                  where: { id: programId },
                  select: {
                      volunteers: {
                          select: {
                              programId: true,
                              personId: true,
                              isCore: true,
                              person: { select: { id: true, name: true, email: true } },
                          },
                      },
                      participants: {
                          where: ENROLLED_PARTICIPANT,
                          select: {
                              programId: true,
                              personId: true,
                              status: true,
                              pendingSince: true,
                              person: {
                                  select: {
                                      id: true,
                                      name: true,
                                      email: true,
                                      phone: true,
                                      dateOfBirth: true,
                                      isDeclaredAdult: true,
                                      ageToCome: true,
                                      householdId: true,
                                      household: {
                                          select: {
                                              id: true,
                                              // The family's parents, for the roster's "call someone" band.
                                              // householdId and isHouseholdLead are BOTH scope keys for the
                                              // Person their_program_households binding: drop either and a
                                              // lead resolves no scope, so name/email/phone strip away.
                                              householdMembers: {
                                                  where: leadMembersWhere(),
                                                  orderBy: { id: "asc" },
                                                  select: { id: true, householdId: true, isHouseholdLead: true, name: true, email: true, phone: true },
                                              },
                                              emergencyContacts: {
                                                  where: VALID_CONTACT_WHERE,
                                                  orderBy: [{ priority: "asc" }, { id: "asc" }],
                                                  // householdId is the EmergencyContact ROW_SCOPE_KEY: without it
                                                  // scopesHeld() fails closed (empty scope set) and the stripper drops
                                                  // name/phone/relationship for EVERY viewer, incl. admin/board.
                                                  select: { id: true, householdId: true, name: true, phone: true, relationship: true },
                                              },
                                          },
                                      },
                                  },
                              },
                          },
                      },
                  },
              })
            : null,
    ]);

    if (!program) throw notFound('Program not found');
    const { confirmationRemindersSetAt, ...run } = program;

    const isSessionUser = auth.type === 'session';
    const sessionUser = isSessionUser ? auth.user : undefined;
    const isSysAdminOrBoard = hasAnyRole(sessionUser, SYSADMIN_OR_BOARD);
    const isLeadMentor = !!sessionUser && sessionUser.id === program.leadMentorId;
    const isCoreVolunteer = !!sessionUser && !!rosterBag?.volunteers.some(v => v.personId === sessionUser.id && v.isCore);
    const isAdministrator = role === 'programAdministrator';
    // The view goes to the first role a caller holds, so a core volunteer or Finance who also administers is asked directly.
    const alsoAdministers = !!sessionUser && (role === 'programCoreVolunteer' || role === 'isFinance')
        && (await prisma.programAdministrator.findMany({ where: { programId, personId: sessionUser.id }, select: { programId: true } })).length > 0;
    const setup = { programId: program.id, remindersSaved: confirmationRemindersSetAt !== null, viewerAdministers: isAdministrator || alsoAdministers };
    // Finance reads the roster to enroll places paid outside the store; administrators chase unconfirmed and unpaid places.
    const seesWholeProgram = isSysAdminOrBoard || !!sessionUser?.isFinance || isLeadMentor || isCoreVolunteer || isAdministrator;

    // A members-only program is hidden unless its leader opted it into the public
    // catalogue (publiclyVisible) — then anyone may view its detail, but the
    // enrollment route still gates joining on a settled membership. The membership fee is settled,
    // not "is a member": a paid household awaiting background clearance is admitted.
    // Anyone else gets the missing-program 404, so the answer never shows which ids exist.
    if (program.orgMemberOnly && !program.publiclyVisible && !seesWholeProgram) {
        if (!sessionUser || !(await isMembershipFeeSettled(sessionUser.id))) throw notFound('Program not found');
    }

    // Anonymous and non-enrolled callers get the catalog fields and counts only.
    if (!rosterBag) return { Program: run, ProgramRosterAge: [], ProgramReservationSetup: setup, ProgramStaffCheck: [] };

    const viewerIsLeader = (isLeadMentor || isCoreVolunteer || isAdministrator) && !isSysAdminOrBoard;
    const today = await orgToday();
    const emailWithheldFrom = emailWithheldParticipants(rosterBag.participants, viewerIsLeader, today);
    const ages = rosterBag.participants.map(p => ({
        personId: p.personId,
        age: p.person.dateOfBirth ? calculateAge(p.person.dateOfBirth, program.startAt) : null,
    }));
    const roster = rosterBag.participants.map(p => ({
        ...p,
        person: { ...rosterPerson(adultPhoneOnly(p.person, program.startAt), viewerIsLeader, today), household: rosterHousehold(p.person.household, emailWithheldFrom) },
    }));

    if (seesWholeProgram) {
        const volunteers = rosterBag.volunteers.map(v => ({ ...v, person: withholdEmail(v.person, emailWithheldFrom) }));
        // A finished run's staff need no badge, and its old leader keeps no view of their checks.
        const staffChecks = program.phase === 'FINISHED' ? [] : await staffCheckEntries(programId, rosterBag.volunteers, sessionUser?.id, today);
        return { Program: { ...run, volunteers, participants: roster }, ProgramRosterAge: ages, ProgramReservationSetup: setup, ProgramStaffCheck: staffChecks };
    }

    // The enrolled household's view. Payment status (status = paid vs not paid yet)
    // is staff's, plus a household lead's for their own household and any other known
    // adult's for their own place. The stripper can't express "own household", so other
    // rows are dropped of it here — including every row for a youth.
    // The household is read from the DB, not the session, so a move applies at once.
    const viewer = sessionUser ? await householdPaymentViewer(sessionUser.id) : null;
    // A reservation owes nothing, so its status says nothing about payment: everyone
    // in the household sees it.
    const ownHouseholdId = viewer?.householdId ?? (sessionUser
        ? (await prisma.person.findUnique({ where: { id: sessionUser.id }, select: { householdId: true } }))?.householdId
        : undefined);
    const inHousehold = (p: { personId: number; person: { householdId: number } | null }) =>
        p.personId === sessionUser?.id || (ownHouseholdId !== undefined && p.person?.householdId === ownHouseholdId);
    const participants = roster.map(({ status, pendingSince, ...row }) => {
        if (seesHouseholdPaymentStatus(viewer) && inHousehold(row)) return { ...row, status, pendingSince };
        if (viewer && row.personId === sessionUser?.id) return { ...row, status };
        return status === 'RESERVED' && inHousehold(row) ? { ...row, status } : row;
    });
    return { Program: { ...run, volunteers: rosterBag.volunteers, participants }, ProgramRosterAge: ages, ProgramReservationSetup: setup, ProgramStaffCheck: [] };
});

// Whether each of the run's volunteers and administrators lacks a current background check on `today`,
// and whether they are the viewer or in the viewer's household.
async function staffCheckEntries(programId: number, volunteers: readonly { personId: number }[], viewerId: number | undefined, today: Date): Promise<StaffCheck[]> {
    const administrators = await prisma.programAdministrator.findMany({ where: { programId }, select: { personId: true } });
    const staff = [...new Set([...volunteers, ...administrators].map(s => s.personId))];
    const [lapsed, isOwnHousehold, people] = await Promise.all([
        peopleLackingCurrentCheck(prisma, staff, today),
        ownHouseholdTest(prisma, viewerId),
        prisma.person.findMany({ where: { id: { in: staff } }, select: { id: true, householdId: true } }),
    ]);
    const householdOf = new Map(people.map(p => [p.id, p.householdId]));
    return staff.map(personId => ({
        personId,
        programId,
        bgCheckLapsed: lapsed.has(personId),
        ownHousehold: isOwnHousehold({ id: personId, householdId: householdOf.get(personId) ?? null }),
    }));
}

// The lead mentor, a sysadmin or a board member edits the program; lib/programs/update.ts gates each field.
export const PATCH = handler<{ id: string }>('PATCH /api/programs/[id]', async ({ req, auth, params }) => {
    if (auth.type !== 'session') throw unauthorized();
    let programId: number;
    try {
        programId = parseId(params.id, "program ID");
    } catch (error) {
        throw toApiResponseError(error);
    }

    const access = await authorizeProgramEdit(programId, auth.user);
    if (!access.ok) throw refusalError(access.refusal, access.message);

    const body: unknown = await req.json().catch(() => null);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest("Send the program fields to change.");
    const patch: ProgramPatch = body;
    const result = await updateProgram(access.program, patch, auth.user);
    if (!result.ok) throw refusalError(result.refusal, result.message);

    return { ProgramSaved: { programId, ...(result.warning && { warning: result.warning }), ...(result.notice && { notice: result.notice }) } };
});

function refusalError(refusal: ProgramRefusal, message: string): ApiResponseError {
    return new ApiResponseError(REFUSAL_STATUS[refusal], message, refusal === 'acknowledge' ? DEADLINE_ACKNOWLEDGEMENT_CODE : undefined);
}

const REFUSAL_STATUS: Record<ProgramRefusal, number> = {
    invalid: 400,
    forbidden: 403,
    not_found: 404,
    conflict: 409,
    acknowledge: 409,
};
