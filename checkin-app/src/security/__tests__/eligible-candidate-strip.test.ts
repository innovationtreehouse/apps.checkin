/**
 * @jest-environment node
 */
/**
 * The eligible-participants staff search returns names only: an
 * EligibleCandidate row keeps id, name, the computed age label and
 * ownHousehold, and drops any contact or date-of-birth field a query might over-select.
 */
import '@/security/registry';
import { stripValue } from '@/security/stripper';
import type { CallerContext } from '@/security/access-resolvers';
import { getRoute } from '@/security/core';

function ctx(): CallerContext {
    return {
        selfId: undefined,
        householdId: undefined,
        isKeyholder: false,
        isKiosk: false,
        programsLed: new Set([1]),
        programsCoreVolIn: new Set(),
        participantIdsInScopePrograms: new Set(),
        householdIdsInScopePrograms: new Set(),
        eventIdsInScopePrograms: new Set(),
        activeVisitorIds: new Set(),
        ledHouseholdMemberIds: new Set(),
    };
}

const VIEWS = getRoute('GET /api/programs/[id]/eligible-participants')?.orderedView ?? [];

it('admits the roster staff roles', () => {
    expect(VIEWS.map(([role]) => role)).toEqual(['isSysadmin', 'isBoardMember', 'isFinance', 'programLeadMentor', 'programAdministrator']);
});

it.each(VIEWS)('%s keeps id, name, ageWarning and ownHousehold; drops email and dateOfBirth', (_role, tokens) => {
    for (const ownHousehold of [true, false]) {
        const kept = { id: 5, name: 'Kiki Kid', ageWarning: 'Too young', ownHousehold };
        const row = { ...kept, email: 'kiki@example.com', dateOfBirth: '2018-01-01', phone: '5125550000' };
        expect(stripValue('EligibleCandidate', row, tokens, ctx())).toEqual(kept);
    }
});
