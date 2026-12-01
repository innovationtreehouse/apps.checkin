/**
 * @jest-environment node
 */
/**
 * The pickup list (GET /api/trusted-adults/operational) passes a trusted adult's
 * origin to the board and sysadmins, and strips it for keyholders and program leads.
 */
import { stripValue } from '@/security/stripper';
import type { CallerContext } from '@/security/access-resolvers';
import { getRoute, type Role, type Token } from '@/security/core';
import '@/security/registry';

const HOUSEHOLD_ID = 10;

function ctx(opts: Partial<CallerContext> = {}): CallerContext {
    return {
        selfId: 1,
        householdId: 99,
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

function view(role: Role): readonly Token[] {
    const entry = getRoute('GET /api/trusted-adults/operational')?.orderedView.find(([r]) => r === role);
    if (!entry) throw new Error(`no orderedView entry for ${role}`);
    return entry[1];
}

const row = () => ({
    id: 1,
    householdId: HOUSEHOLD_ID,
    trustedAdultName: 'Gary Guardian',
    origin: 'STAFF_ENTERED',
});

describe('trusted-adult pickup list strip: origin', () => {
    it.each<Role>(['isSysadmin', 'isBoardMember'])('passes origin to %s', (role) => {
        const out = stripValue('TrustedAdult', row(), view(role), ctx()) as Record<string, unknown>;
        expect(out.origin).toBe('STAFF_ENTERED');
    });

    it('strips origin for a keyholder', () => {
        const out = stripValue('TrustedAdult', row(), view('isKeyholder'), ctx({ isKeyholder: true })) as Record<string, unknown>;
        expect(out.trustedAdultName).toBe('Gary Guardian');
        expect(out.origin).toBeUndefined();
    });

    it('strips origin for a program lead on the catch-all', () => {
        const lead = ctx({ householdIdsInScopePrograms: new Set([HOUSEHOLD_ID]) });
        const out = stripValue('TrustedAdult', row(), view('authenticated'), lead) as Record<string, unknown>;
        expect(out.trustedAdultName).toBe('Gary Guardian');
        expect(out.origin).toBeUndefined();
    });
});
