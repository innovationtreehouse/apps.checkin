/**
 * @jest-environment node
 */
/**
 * Whether a run's staff member has a lapsed background check, and whether they
 * are in the viewer's own household, on GET /api/programs/[id], reach the run's
 * leader, the Board and sysadmin.
 * Every other view keeps the personId and programId alone, and no view gets a
 * check date.
 */
import { stripValue } from '@/security/stripper';
import type { CallerContext } from '@/security/access-resolvers';
import { getRoute, type Role, type Token } from '@/security/core';
import { scopesHeld } from '@/security/scopeBindings';
import '@/security/registry';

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

const ENDPOINT = 'GET /api/programs/[id]';
const RUN = 42;
const STAFF = 7;
const row = { personId: STAFF, programId: RUN, bgCheckLapsed: true, ownHousehold: true };
const bare = { personId: STAFF, programId: RUN };

function view(role: Role): readonly Token[] {
    const entry = getRoute(ENDPOINT)?.orderedView.find(([r]) => r === role);
    if (!entry) throw new Error(`no ${role} view`);
    return entry[1];
}

const strip = (role: Role, caller: CallerContext, value: object = row) => stripValue('ProgramStaffCheck', value, view(role), caller);

// Each role's caller holds that role on this run (or none, for the global roles).
const callerFor: Record<string, CallerContext> = {
    programLeadMentor: ctx({ programsLed: new Set([RUN]) }),
    programCoreVolunteer: ctx({ programsCoreVolIn: new Set([RUN]), participantIdsInScopePrograms: new Set([STAFF]) }),
    programAdministrator: ctx({ programsAdministered: new Set([RUN]), participantIdsInAdministeredPrograms: new Set([STAFF]) }),
    programEnrolledHousehold: ctx({ programsEnrolledIn: new Set([RUN]) }),
    anyone: ctx({ selfId: undefined, householdId: undefined }),
};
const caller = (role: Role) => callerFor[role] ?? ctx();

const GRANTED: Role[] = ['isSysadmin', 'isBoardMember', 'programLeadMentor'];

describe('ProgramStaffCheck on GET /api/programs/[id]', () => {
    it('is declared in the route returns and gated as a roster model', () => {
        const route = getRoute(ENDPOINT);
        expect(route?.returns).toContain('ProgramStaffCheck');
        expect(route?.rosterModels).toContain('ProgramStaffCheck');
    });

    it.each(GRANTED)('%s sees whether the check has lapsed and ownHousehold', role => {
        expect(strip(role, caller(role))).toEqual(row);
        const other = { ...row, bgCheckLapsed: false, ownHousehold: false };
        expect(strip(role, caller(role), other)).toEqual(other);
    });

    const others = (getRoute(ENDPOINT)?.orderedView ?? []).map(([role]) => role).filter(role => !GRANTED.includes(role));

    it('covers every other role in the view', () => {
        expect(others).toEqual(expect.arrayContaining([
            'isFinance', 'programCoreVolunteer', 'programAdministrator', 'programEnrolledHousehold', 'authenticated', 'anyone',
        ]));
    });

    it.each(others)('%s gets it stripped', role => {
        expect(strip(role, caller(role))).toEqual(bare);
    });

    it("a leader sees nothing on another run's staff", () => {
        const otherLeader = ctx({ programsLed: new Set([RUN + 1]) });
        expect(strip('programLeadMentor', otherLeader)).toEqual(bare);
    });

    it('the staff member sees nothing on their own row', () => {
        expect(strip('authenticated', ctx({ selfId: STAFF }))).toEqual(bare);
    });

    it("only the run's leader holds the scope, not its core volunteers or administrators", () => {
        expect(scopesHeld('ProgramStaffCheck', row, callerFor.programLeadMentor).has('their_led_program_staff')).toBe(true);
        expect(scopesHeld('ProgramStaffCheck', row, callerFor.programCoreVolunteer).has('their_led_program_staff')).toBe(false);
        expect(scopesHeld('ProgramStaffCheck', row, callerFor.programAdministrator).has('their_led_program_staff')).toBe(false);
    });

    it('a row without programId keeps nothing from the leader', () => {
        expect(strip('programLeadMentor', callerFor.programLeadMentor, { personId: STAFF, bgCheckLapsed: true })).toEqual({ personId: STAFF });
    });

    it('drops any undeclared field, a check date included', () => {
        expect(strip('isSysadmin', ctx(), { ...row, lastBackgroundCheck: '2024-01-01' })).toEqual(row);
    });

    it("the leader's grant reaches no participant's internal Person field", () => {
        const leader = ctx({ programsLed: new Set([RUN]), participantIdsInScopePrograms: new Set([STAFF]) });
        const person = stripValue('Person', { id: STAFF, lastBackgroundCheck: '2024-01-01' }, view('programLeadMentor'), leader);
        expect(person).not.toHaveProperty('lastBackgroundCheck');
    });
});
