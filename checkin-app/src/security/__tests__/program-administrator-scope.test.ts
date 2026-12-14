/**
 * @jest-environment node
 */
/**
 * Program administrators: the programsAdministered claim, the programAdministrator
 * role, the reservation staff gate, the family's confirm gate, and the
 * administrator's roster view, which carries household leads' contact details
 * (pii) and no participant's own.
 */
import prisma from '@/lib/prisma';
import { stripValue } from '@/security/stripper';
import { buildCallerContext, callerHoldsRole, resolveAccess, type CallerContext } from '@/security/access-resolvers';
import { scopesHeld } from '@/security/scopeBindings';
import { getRoute, type Authorize, type CtxNeeds, type Role, type Token } from '@/security/core';
import { ENROLLED_PARTICIPANT } from '@/lib/person/filters';
import type { AuthResult, AuthenticatedUser } from '@/types/auth';
import '@/security/registry';

const PROGRAM = 3;
const OTHER_PROGRAM = 4;
const CHILD = 7;
const PARENT = 8;
const SIBLING = 9;
const FAMILY = 20;

function ctx(opts: Partial<CallerContext> = {}): CallerContext {
    return {
        selfId: 1,
        householdId: 10,
        isKeyholder: false,
        isKiosk: false,
        programsLed: new Set(),
        programsCoreVolIn: new Set(),
        participantIdsInScopePrograms: new Set(),
        householdIdsInScopePrograms: new Set(),
        eventIdsInScopePrograms: new Set(),
        activeVisitorIds: new Set(),
        ledHouseholdMemberIds: new Set(),
        ...opts,
    };
}

const administrator = ctx({
    programsAdministered: new Set([PROGRAM]),
    participantIdsInAdministeredPrograms: new Set([CHILD]),
    householdIdsInAdministeredPrograms: new Set([FAMILY]),
});

function user(over: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
    return {
        id: 1,
        email: 'p1@example.com',
        isSysadmin: false,
        isBoardMember: false,
        isKeyholder: false,
        isBackgroundCheckReviewer: false,
        isOperations: false,
        isInventoryManager: false,
        ...over,
    };
}

function session(over: Partial<AuthenticatedUser> = {}): AuthResult {
    return { type: 'session', user: user(over) };
}

async function admits(authorize: Authorize, auth: AuthResult, params: Record<string, string>, callerContext = ctx()) {
    return (await resolveAccess(authorize, { auth, params, callerContext })).allowed;
}

function view(endpoint: string, role: Role): readonly Token[] {
    const entry = getRoute(endpoint)?.orderedView.find(([r]) => r === role);
    if (!entry) throw new Error(`no ${role} view on ${endpoint}`);
    return entry[1];
}

describe('programAdministrator role', () => {
    it('holds on a program the caller administers, and on no other', () => {
        expect(callerHoldsRole('programAdministrator', session(), { id: String(PROGRAM) }, administrator)).toBe(true);
        expect(callerHoldsRole('programAdministrator', session(), { id: String(OTHER_PROGRAM) }, administrator)).toBe(false);
        expect(callerHoldsRole('programAdministrator', session(), {}, administrator)).toBe(false);
    });

    it('does not hold when the claim was not fetched', () => {
        expect(callerHoldsRole('programAdministrator', session(), { id: String(PROGRAM) }, ctx())).toBe(false);
    });

    it('is not a leader or core-volunteer role', () => {
        expect(callerHoldsRole('programLeadMentor', session(), { id: String(PROGRAM) }, administrator)).toBe(false);
        expect(callerHoldsRole('programCoreVolunteer', session(), { id: String(PROGRAM) }, administrator)).toBe(false);
    });
});

describe("'program-reservation-staff'", () => {
    const params = { id: String(PROGRAM) };

    it('admits the program leader, its administrators, the Board and sysadmins', async () => {
        expect(await admits('program-reservation-staff', session(), params, ctx({ programsLed: new Set([PROGRAM]) }))).toBe(true);
        expect(await admits('program-reservation-staff', session(), params, administrator)).toBe(true);
        expect(await admits('program-reservation-staff', session({ isBoardMember: true }), params)).toBe(true);
        expect(await admits('program-reservation-staff', session({ isSysadmin: true }), params)).toBe(true);
    });

    it('refuses a core volunteer, Finance, an administrator of another program, and anyone else', async () => {
        expect(await admits('program-reservation-staff', session(), params, ctx({ programsCoreVolIn: new Set([PROGRAM]) }))).toBe(false);
        expect(await admits('program-reservation-staff', session({ isFinance: true }), params)).toBe(false);
        expect(await admits('program-reservation-staff', session(), { id: String(OTHER_PROGRAM) }, administrator)).toBe(false);
        expect(await admits('program-reservation-staff', session(), params)).toBe(false);
        expect(await admits('program-reservation-staff', session(), {}, administrator)).toBe(false);
    });
});

describe('move between runs (reservation staff on both)', () => {
    const MOVE = 'POST /api/programs/[id]/reservations/[personId]/move';
    const both: Authorize = { programReservationStaff: { andProgram: { body: 'fromProgramId' } } };
    const params = { id: String(PROGRAM), personId: String(CHILD) };
    const from = { fromProgramId: OTHER_PROGRAM };
    const gate = (auth: AuthResult, body: unknown, callerContext = ctx(), p: Record<string, string> = params) =>
        resolveAccess(both, { auth, params: p, callerContext, body }).then(r => r.allowed);

    it('registers the move behind the two-run gate', () => {
        expect(getRoute(MOVE)?.authorize).toEqual(both);
        expect(getRoute(MOVE)?.ctxNeeds).toMatchObject({ programs: true, administeredPrograms: true });
    });

    it('admits staff of both runs, the Board and sysadmins', async () => {
        expect(await gate(session(), from, ctx({ programsLed: new Set([PROGRAM, OTHER_PROGRAM]) }))).toBe(true);
        expect(await gate(session(), from, ctx({ programsLed: new Set([PROGRAM]), programsAdministered: new Set([OTHER_PROGRAM]) }))).toBe(true);
        expect(await gate(session(), { fromProgramId: String(OTHER_PROGRAM) }, ctx({ programsAdministered: new Set([PROGRAM, OTHER_PROGRAM]) }))).toBe(true);
        expect(await gate(session({ isBoardMember: true }), from)).toBe(true);
        expect(await gate(session({ isSysadmin: true }), from)).toBe(true);
    });

    it('refuses staff of only the target or only the source run', async () => {
        expect(await gate(session(), from, ctx({ programsLed: new Set([PROGRAM]) }))).toBe(false);
        expect(await gate(session(), from, administrator)).toBe(false);
        expect(await gate(session(), from, ctx({ programsLed: new Set([OTHER_PROGRAM]) }))).toBe(false);
    });

    it('refuses a missing or unreadable source, a missing target, Finance and core volunteers', async () => {
        const staffOfBoth = ctx({ programsLed: new Set([PROGRAM, OTHER_PROGRAM]) });
        expect(await gate(session(), {}, staffOfBoth)).toBe(false);
        expect(await gate(session(), undefined, staffOfBoth)).toBe(false);
        expect(await gate(session(), { fromProgramId: '4e0' }, staffOfBoth)).toBe(false);
        expect(await gate(session({ isBoardMember: true }), {})).toBe(false);
        expect(await gate(session(), from, staffOfBoth, { personId: String(CHILD) })).toBe(false);
        expect(await gate(session({ isFinance: true }), from)).toBe(false);
        expect(await gate(session(), from, ctx({ programsCoreVolIn: new Set([PROGRAM, OTHER_PROGRAM]) }))).toBe(false);
    });
});

describe("'program-roster-staff' (the people picker)", () => {
    it('admits the program administrators', async () => {
        expect(await admits('program-roster-staff', session(), { id: String(PROGRAM) }, administrator)).toBe(true);
        expect(await admits('program-roster-staff', session(), { id: String(OTHER_PROGRAM) }, administrator)).toBe(false);
    });

    it('gives the administrator view names only', () => {
        expect(view('GET /api/programs/[id]/eligible-participants', 'programAdministrator')).toEqual(['public']);
    });
});

describe("'person-or-household-lead' (confirm and decline)", () => {
    const LEAD = 30;
    const OUTSIDER = 31;
    const people: Record<number, { householdId: number; isHouseholdLead: boolean }> = {
        [CHILD]: { householdId: FAMILY, isHouseholdLead: false },
        [LEAD]: { householdId: FAMILY, isHouseholdLead: true },
        [OUTSIDER]: { householdId: 99, isHouseholdLead: true },
    };
    beforeEach(() => {
        prisma.person.findUnique = jest.fn(async ({ where }: { where: { id: number } }) => people[where.id] ?? null) as unknown as typeof prisma.person.findUnique;
    });
    const params = (personId: number) => ({ id: String(PROGRAM), personId: String(personId) });

    it('admits an adult acting for themself', async () => {
        expect(await admits('person-or-household-lead', session({ id: CHILD, ageBand: 'adult' }), params(CHILD))).toBe(true);
    });

    it('refuses a minor acting for themself', async () => {
        expect(await admits('person-or-household-lead', session({ id: CHILD, ageBand: 'youth' }), params(CHILD))).toBe(false);
        expect(await admits('person-or-household-lead', session({ id: CHILD }), params(CHILD))).toBe(false);
    });

    it("admits a lead of the person's household", async () => {
        expect(await admits('person-or-household-lead', session({ id: LEAD, ageBand: 'adult' }), params(CHILD))).toBe(true);
    });

    it('refuses a lead of another household, and the Board and sysadmins', async () => {
        expect(await admits('person-or-household-lead', session({ id: OUTSIDER, ageBand: 'adult' }), params(CHILD))).toBe(false);
        expect(await admits('person-or-household-lead', session({ isSysadmin: true, isBoardMember: true }), params(CHILD))).toBe(false);
    });

    it('refuses a malformed or missing person id', async () => {
        for (const personId of ['', '0', '-7', '7.5', '7abc']) {
            expect(await admits('person-or-household-lead', session({ id: CHILD, ageBand: 'adult' }), { id: String(PROGRAM), personId })).toBe(false);
        }
        expect(await admits('person-or-household-lead', session({ id: CHILD, ageBand: 'adult' }), { id: String(PROGRAM) })).toBe(false);
    });
});

describe('the administrator roster view on GET /api/programs/[id]', () => {
    const tokens = view('GET /api/programs/[id]', 'programAdministrator');
    const person = (id: number, isHouseholdLead: boolean) => ({
        id,
        name: `P${id}`,
        email: `p${id}@example.com`,
        phone: '555',
        dateOfBirth: '2012-01-01',
        householdId: FAMILY,
        isHouseholdLead,
    });

    it('sits after the leader and core-volunteer views, so neither is narrowed by it', () => {
        const roles = getRoute('GET /api/programs/[id]')!.orderedView.map(([r]) => r);
        expect(roles.indexOf('programAdministrator')).toBeGreaterThan(roles.indexOf('programCoreVolunteer'));
        expect(roles.indexOf('programAdministrator')).toBeLessThan(roles.indexOf('programEnrolledHousehold'));
    });

    it("shows a participant's name but not their contact details or date of birth, whatever their age", () => {
        expect(stripValue('Person', person(CHILD, false), tokens, administrator)).toEqual({
            id: CHILD, name: `P${CHILD}`, householdId: FAMILY, isHouseholdLead: false,
        });
    });

    it("shows the household lead's contact details, and not a sibling's", () => {
        expect(stripValue('Person', person(PARENT, true), tokens, administrator)).toMatchObject({ email: `p${PARENT}@example.com` });
        expect(stripValue('Person', person(SIBLING, false), tokens, administrator)).not.toHaveProperty('email');
    });

    it('shows no contact details on another program', () => {
        const other = ctx({ programsAdministered: new Set([OTHER_PROGRAM]) });
        expect(stripValue('Person', person(PARENT, true), tokens, other)).not.toHaveProperty('email');
    });

    it('shows the reserved/paid mark and nothing on how anyone pays', () => {
        const place = {
            programId: PROGRAM,
            personId: CHILD,
            status: 'PENDING',
            pendingSince: '2026-11-01',
            reservedById: 1,
            isPaymentPlanRequested: true,
            shopifyOrderId: 'x',
        };
        expect(stripValue('ProgramParticipant', place, tokens, administrator)).toEqual({
            programId: PROGRAM, personId: CHILD, status: 'PENDING',
        });
    });

    it('resolves only the administrator scopes, never the leader ones', () => {
        const held = scopesHeld('Person', person(CHILD, false), administrator);
        expect(held.has('their_administered_participants')).toBe(true);
        expect(held.has('their_program_participants')).toBe(false);
        expect(scopesHeld('Person', person(PARENT, true), administrator).has('their_administered_households')).toBe(true);
        expect(scopesHeld('ProgramParticipant', { programId: PROGRAM, personId: CHILD }, administrator).has('their_administered_participants')).toBe(true);
        expect(scopesHeld('ProgramAdministrator', { programId: PROGRAM, personId: 1 }, administrator).has('their_administered_participants')).toBe(true);
    });
});

describe('the programsAdministered prefetch', () => {
    const NEEDS: CtxNeeds = {
        programs: false,
        programHouseholds: false,
        programEvents: false,
        activeVisitors: false,
        ledHouseholdMembers: false,
        householdMembers: false,
        enrolledPrograms: false,
        administeredPrograms: true,
        administeredHouseholds: true,
    };

    it("reads the caller's administrator rows, their enrolled participants and those participants' households", async () => {
        const administratorFindMany = jest.fn().mockResolvedValue([{ programId: PROGRAM, program: { participants: [{ personId: CHILD }] } }]);
        const personFindMany = jest.fn().mockResolvedValue([{ householdId: FAMILY }]);
        prisma.programAdministrator.findMany = administratorFindMany;
        prisma.person.findMany = personFindMany;

        const built = await buildCallerContext(session(), NEEDS);

        expect(administratorFindMany).toHaveBeenCalledWith({
            where: { personId: 1 },
            select: { programId: true, program: { select: { participants: { where: ENROLLED_PARTICIPANT, select: { personId: true } } } } },
        });
        expect(personFindMany).toHaveBeenCalledWith({ where: { id: { in: [CHILD] } }, select: { householdId: true } });
        expect(built.programsAdministered).toEqual(new Set([PROGRAM]));
        expect(built.participantIdsInAdministeredPrograms).toEqual(new Set([CHILD]));
        expect(built.householdIdsInAdministeredPrograms).toEqual(new Set([FAMILY]));
    });

    it('leaves the claim unset for a route that does not need it', async () => {
        const built = await buildCallerContext(session(), { ...NEEDS, administeredPrograms: false, administeredHouseholds: false });
        expect(built.programsAdministered).toBeUndefined();
    });
});
