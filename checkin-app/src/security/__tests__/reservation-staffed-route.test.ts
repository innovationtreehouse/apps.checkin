/**
 * @jest-environment node
 */
/**
 * GET /api/programs/reservation-staffed: any session is admitted, the rows are
 * the runs reservationStaffRuns names (the predicate the reservation staff
 * gates admit by), and a row carries only public Program and
 * ProgramReservationSetup fields.
 */
import prisma from '@/lib/prisma';
import { stripValue } from '@/security/stripper';
import { reservationStaffRuns, resolveAccess, runsReservableBy, type CallerContext } from '@/security/access-resolvers';
import { getRoute, type Authorize } from '@/security/core';
import type { AuthResult, AuthenticatedUser } from '@/types/auth';
import '@/security/registry';

const ENDPOINT = 'GET /api/programs/reservation-staffed';
const LED = 3;
const ADMINISTERED = 4;
const NEITHER = 5;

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

function session(over: Partial<AuthenticatedUser> = {}): AuthResult {
    return {
        type: 'session',
        user: {
            id: 1,
            email: 'p1@example.com',
            isSysadmin: false,
            isBoardMember: false,
            isKeyholder: false,
            isBackgroundCheckReviewer: false,
            isOperations: false,
            isInventoryManager: false,
            ...over,
        },
    };
}

const staff = ctx({ programsLed: new Set([LED]), programsAdministered: new Set([ADMINISTERED]) });

describe('the registry entry', () => {
    const route = getRoute(ENDPOINT);

    it('admits any session and returns public Program and ProgramReservationSetup rows under "programs"', () => {
        expect(route).toMatchObject({
            authorize: 'authenticated',
            envelope: 'programs',
            returns: ['Program', 'ProgramReservationSetup'],
            orderedView: [['authenticated', ['public']]],
        });
    });

    it('admits a session with no runs, and refuses the unauthenticated and kiosks', async () => {
        const gate = (auth: AuthResult) => resolveAccess(route!.authorize, { auth, params: {}, callerContext: ctx() }).then(r => r.allowed);
        expect(await gate(session())).toBe(true);
        expect(await gate({ type: 'unauthenticated' })).toBe(false);
        expect(await gate({ type: 'kiosk' })).toBe(false);
    });

    it('strips every non-public Program field from a row', () => {
        const row = {
            id: LED,
            name: 'Robotics',
            phase: 'RUNNING',
            reservationsEnabled: true,
            confirmationDeadline: '2026-12-20',
            ongoingReminderSentAt: '2026-11-01T00:00:00.000Z',
        };
        expect(stripValue('Program', row, route!.orderedView[0][1], ctx())).toEqual({
            id: LED, name: 'Robotics', phase: 'RUNNING', reservationsEnabled: true, confirmationDeadline: '2026-12-20',
        });
    });

    it('ships whether the reminder schedule is saved, never when', () => {
        const row = { programId: LED, remindersSaved: true, confirmationRemindersSetAt: '2026-11-01T00:00:00.000Z' };
        expect(stripValue('ProgramReservationSetup', row, route!.orderedView[0][1], ctx())).toEqual({
            programId: LED, remindersSaved: true,
        });
    });
});

describe('reservationStaffRuns', () => {
    it('is every run for the Board and sysadmins', () => {
        expect(reservationStaffRuns(session({ isBoardMember: true }), ctx())).toBe('every');
        expect(reservationStaffRuns(session({ isSysadmin: true }), ctx())).toBe('every');
    });

    it('is the runs led and administered for anyone else', () => {
        expect(reservationStaffRuns(session(), staff)).toEqual(new Set([LED, ADMINISTERED]));
        expect(reservationStaffRuns(session(), ctx({ programsLed: new Set([LED]) }))).toEqual(new Set([LED]));
    });

    it('leaves out runs core-volunteered on, and Finance gets none', () => {
        expect(reservationStaffRuns(session(), ctx({ programsCoreVolIn: new Set([NEITHER]) }))).toEqual(new Set());
        expect(reservationStaffRuns(session({ isFinance: true }), ctx())).toEqual(new Set());
    });

    it('agrees with the reservation staff gates on every run', async () => {
        const one: Authorize = 'program-reservation-staff';
        const move: Authorize = { programReservationStaff: { andProgram: { body: 'fromProgramId' } } };
        const callers: [AuthResult, CallerContext][] = [
            [session(), staff],
            [session(), ctx({ programsCoreVolIn: new Set([NEITHER]) })],
            [session({ isFinance: true }), ctx()],
            [session({ isBoardMember: true }), ctx()],
            [session({ isSysadmin: true }), ctx()],
        ];
        for (const [auth, callerContext] of callers) {
            const runs = reservationStaffRuns(auth, callerContext);
            for (const id of [LED, ADMINISTERED, NEITHER]) {
                const listed = runs === 'every' || runs.has(id);
                const params = { id: String(id) };
                expect((await resolveAccess(one, { auth, params, callerContext })).allowed).toBe(listed);
                expect((await resolveAccess(move, { auth, params, callerContext, body: { fromProgramId: id } })).allowed).toBe(listed);
            }
        }
    });
});

describe('runsReservableBy', () => {
    beforeEach(() => {
        prisma.program.findMany = jest.fn().mockResolvedValue([{ id: LED, participants: [] }]);
        prisma.programVolunteer.findMany = jest.fn().mockResolvedValue([]);
        prisma.programAdministrator.findMany = jest.fn().mockResolvedValue([{ programId: ADMINISTERED, program: { participants: [] } }]);
        prisma.person.findMany = jest.fn().mockResolvedValue([]);
        prisma.event.findMany = jest.fn().mockResolvedValue([]);
    });

    it("fetches the caller's led and administered runs", async () => {
        expect(await runsReservableBy(session())).toEqual(new Set([LED, ADMINISTERED]));
    });

    it('is every run for the Board and sysadmins, with no fetch', async () => {
        expect(await runsReservableBy(session({ isBoardMember: true }))).toBe('every');
        expect(await runsReservableBy(session({ isSysadmin: true }))).toBe('every');
        expect(prisma.program.findMany).not.toHaveBeenCalled();
        expect(prisma.programAdministrator.findMany).not.toHaveBeenCalled();
    });

    it('is no run for the unauthenticated', async () => {
        expect(await runsReservableBy({ type: 'unauthenticated' })).toEqual(new Set());
    });
});
