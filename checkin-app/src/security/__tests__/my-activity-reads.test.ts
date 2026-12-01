/**
 * @jest-environment node
 */
/**
 * Admission and view for the caller's own activity reads (registry.ts): a
 * lead's attendance conflicts, the caller's program enrollments and upcoming
 * sessions. Admission cases send a request through handler() with the real
 * authenticateRequest; only next-auth's getServerSession is stubbed
 * (jest.setup.js mocks it). A refused caller never reaches the impl. Row
 * scoping is checked with stripValue against the route's own view.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { classifications, getRoute, type Models, type Role, type Token } from '@/security/core';
import { handler, type ModelBag } from '@/security/handler';
import { stripValue } from '@/security/stripper';
import { SCOPE_BINDINGS } from '@/security/scopeBindings';
import { resolveAccess, type CallerContext } from '@/security/access-resolvers';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;

const CONFLICTS = 'GET /api/my-programs/conflicts';
const PROGRAMS = 'GET /api/programs/mine';
const EVENTS = 'GET /api/events/mine';

type Flag = 'isFinance' | 'isBoardMember' | 'isInventoryManager' | 'isSysadmin' | 'isOperations' | 'isKeyholder' | 'isBackgroundCheckReviewer';
type Claims = Partial<Record<Flag, boolean>> & { householdId?: number; householdLead?: boolean };

function signIn(claims: Claims | null) {
    if (!claims) {
        mockSession.mockResolvedValue(null);
        return;
    }
    mockSession.mockResolvedValue({
        user: {
            id: 5,
            isSysadmin: false,
            isBoardMember: false,
            isKeyholder: false,
            isBackgroundCheckReviewer: false,
            isOperations: false,
            isInventoryManager: false,
            isFinance: false,
            ...claims,
        },
        expires: '2099-01-01',
    });
}

async function call(endpoint: string, claims: Claims | null, bag: ModelBag) {
    signIn(claims);
    const impl = jest.fn(async () => bag);
    const req = new NextRequest(`http://localhost${endpoint.slice('GET '.length)}`);
    const res = await handler(endpoint, impl)(req, { params: Promise.resolve({}) });
    return { res, impl };
}

function ctx(opts: Partial<CallerContext> = {}): CallerContext {
    return {
        selfId: 5,
        householdId: 7,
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

async function admitsKiosk(endpoint: string): Promise<boolean> {
    const route = getRoute(endpoint);
    if (!route) throw new Error(`no registry entry for ${endpoint}`);
    return (await resolveAccess(route.authorize, { auth: { type: 'kiosk' }, params: {}, callerContext: ctx({ selfId: undefined, householdId: undefined, isKiosk: true }) })).allowed;
}

function tokensFor(endpoint: string, role: Role): readonly Token[] {
    const entry = getRoute(endpoint)?.orderedView.find(([r]) => r === role);
    if (!entry) throw new Error(`${endpoint} has no ${role} view`);
    return entry[1];
}

function tierOf(model: Models, field: string): unknown {
    return (classifications[model] as Record<string, unknown>)[field];
}

beforeEach(() => mockSession.mockReset());

describe.each([CONFLICTS, PROGRAMS, EVENTS])('%s admission', (endpoint) => {
    it('admits any session', () => {
        expect(getRoute(endpoint)?.authorize).toBe('authenticated');
    });

    it('401s a signed-out caller', async () => {
        const { res, impl } = await call(endpoint, null, {});
        expect(res.status).toBe(401);
        expect(impl).not.toHaveBeenCalled();
    });

    it('refuses a kiosk', async () => {
        expect(await admitsKiosk(endpoint)).toBe(false);
    });
});

describe(CONFLICTS, () => {
    const visit = { id: 31, arrivedAt: '2026-11-01T17:00:00.000Z', departedAt: null, arrivedVia: 'kiosk', departedVia: null, associatedEventId: null };
    const conflict = { participantId: 20, participantName: 'Lee Rivera', eventId: 9, eventName: 'Robotics', visits: [visit] };

    it('lets a lead read their conflicts in the current shape', async () => {
        const { res } = await call(CONFLICTS, {}, { AttendanceConflict: [conflict] });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ conflicts: [conflict] });
    });

    it('drops the fields a visit does not declare', async () => {
        const { res } = await call(CONFLICTS, {}, {
            AttendanceConflict: [{ ...conflict, visits: [{ ...visit, personId: 20, deletedById: 3, forceCloseToken: 'tok' }] }],
        });
        expect(await res.json()).toEqual({ conflicts: [conflict] });
    });

    // The entry grants everyones:personal: a sibling visit has no person key and
    // often no event, so no scope can bind it. The handler's lead filter is the
    // only guard on whose visit times leave.
    it.failing("keeps another program's visit times from a caller who leads none of it", () => {
        const stripped = stripValue('AttendanceConflict', conflict, tokensFor(CONFLICTS, 'authenticated'), ctx()) as { visits: Record<string, unknown>[] };
        expect(stripped.visits[0]).not.toHaveProperty('arrivedAt');
    });

    it('keeps each field at its source tier', () => {
        for (const field of ['id', 'arrivedAt', 'departedAt', 'arrivedVia', 'departedVia', 'associatedEventId']) {
            expect([field, tierOf('ConflictVisit', field)]).toEqual([field, tierOf('Visit', field)]);
        }
        expect(tierOf('AttendanceConflict', 'participantId')).toBe(tierOf('Visit', 'personId'));
        expect(tierOf('AttendanceConflict', 'participantName')).toBe(tierOf('Person', 'name'));
        expect(tierOf('AttendanceConflict', 'eventId')).toBe(tierOf('Event', 'id'));
        expect(tierOf('AttendanceConflict', 'eventName')).toBe(tierOf('Event', 'name'));
    });
});

describe(PROGRAMS, () => {
    const enrollment = (personId: number) => ({
        programId: 3,
        personId,
        status: 'ACTIVE',
        isPaymentPlanRequested: true,
        person: { id: personId, name: `Person ${personId}` },
        program: { id: 3, name: 'Robotics', startAt: '2026-09-01T00:00:00.000Z', endAt: '2027-06-01T00:00:00.000Z' },
    });
    const withoutPlanFlag = (personId: number) => {
        const { programId, status, person, program } = enrollment(personId);
        return { programId, personId, status, person, program };
    };
    const lead = ctx({ ledHouseholdMemberIds: new Set([5, 6]) });
    const strip = (row: object, tokens: readonly Token[], caller: CallerContext) => stripValue('MyProgramEnrollment', row, tokens, caller);

    it('binds led_households on personId', () => {
        expect(SCOPE_BINDINGS.MyProgramEnrollment).toEqual({ led_households: { field: 'personId', inCtx: 'ledHouseholdMemberIds' } });
    });

    it("gives a lead the payment-plan flag on their household's rows", () => {
        expect(strip(enrollment(6), tokensFor(PROGRAMS, 'householdLead'), lead)).toEqual(enrollment(6));
    });

    it("keeps the payment-plan flag of another household's row from a lead", () => {
        expect(strip(enrollment(99), tokensFor(PROGRAMS, 'householdLead'), lead)).toEqual(withoutPlanFlag(99));
    });

    it('keeps the payment-plan flag from a caller who leads no household, even on their own row', () => {
        expect(strip(enrollment(5), tokensFor(PROGRAMS, 'authenticated'), ctx())).toEqual(withoutPlanFlag(5));
    });

    it('drops the fields an enrollment does not declare', () => {
        const row = { ...enrollment(6), scholarshipRequestKind: 'FULL', pendingSince: '2026-01-01', person: { id: 6, name: 'Person 6', email: 'p6@x.test', dateOfBirth: '2015-01-01' } };
        expect(strip(row, tokensFor(PROGRAMS, 'householdLead'), lead)).toEqual(enrollment(6));
    });

    it('keeps each field at its ProgramParticipant tier', () => {
        for (const field of ['programId', 'personId', 'status', 'isPaymentPlanRequested']) {
            expect([field, tierOf('MyProgramEnrollment', field)]).toEqual([field, tierOf('ProgramParticipant', field)]);
        }
    });

    it('keeps the person and program at their Person and Program tiers', () => {
        for (const field of ['id', 'name']) {
            expect([field, tierOf('ActivityPerson', field)]).toEqual([field, tierOf('Person', field)]);
        }
        for (const field of ['id', 'name', 'startAt', 'endAt']) {
            expect([field, tierOf('ActivityProgram', field)]).toEqual([field, tierOf('Program', field)]);
        }
    });
});

describe(EVENTS, () => {
    const row = (personId: number) => ({
        id: 40,
        name: 'Build night',
        description: 'Bring safety glasses',
        startAt: '2026-12-01T18:00:00.000Z',
        endAt: '2026-12-01T20:00:00.000Z',
        program: { name: 'Robotics' },
        participant: { id: personId, name: `Person ${personId}` },
        rsvp: 'YES',
        isVolunteer: false,
        isLead: false,
    });

    it("lets a member read their sessions in the current shape", async () => {
        const { res } = await call(EVENTS, {}, { MyEventRow: [row(5)] });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual([row(5)]);
    });

    it("drops another person's contact, birth date and RSVP bookkeeping from a row", async () => {
        const { res } = await call(EVENTS, {}, {
            MyEventRow: [{ ...row(99), attendanceConfirmedAt: '2026-12-01T20:00:00.000Z', participant: { id: 99, name: 'Person 99', email: 'p99@x.test', dateOfBirth: '2015-01-01' } }],
        });
        expect(await res.json()).toEqual([row(99)]);
    });

    it('passes the Program Leader flag under its new name', async () => {
        const { isLead, ...rest } = row(5);
        const renamed = { ...rest, isProgramLeader: isLead };
        const { res } = await call(EVENTS, {}, { MyEventRow: [renamed] });
        expect(await res.json()).toEqual([renamed]);
    });

    it('grants nothing above public', () => {
        expect(tokensFor(EVENTS, 'authenticated')).toEqual(['public']);
    });

    it('keeps each field at its source tier', () => {
        for (const field of ['id', 'name', 'description', 'startAt', 'endAt']) {
            expect([field, tierOf('MyEventRow', field)]).toEqual([field, tierOf('Event', field)]);
        }
        expect(tierOf('MyEventRow', 'rsvp')).toBe(tierOf('RSVP', 'status'));
        expect(tierOf('MyEventRow', 'isVolunteer')).toBe(tierOf('ProgramVolunteer', 'personId'));
        expect(tierOf('MyEventRow', 'isLead')).toBe(tierOf('Program', 'leadMentorId'));
        expect(tierOf('MyEventRow', 'isProgramLeader')).toBe(tierOf('Program', 'leadMentorId'));
    });
});
