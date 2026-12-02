/**
 * @jest-environment node
 */
/**
 * GET /api/safety/trusted-adults/conflicts: the board's queue sends the viewer
 * one conflict flag per link, and nothing else.
 */
import { stripBag } from '@/security/stripper';
import type { CallerContext } from '@/security/access-resolvers';
import { getRoute } from '@/security/core';
import '@/security/registry';

const ENDPOINT = 'GET /api/safety/trusted-adults/conflicts';

const ctx: CallerContext = {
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
};

describe('trusted-adult conflicts strip', () => {
    it('admits only sysadmins and board members', () => {
        const route = getRoute(ENDPOINT);
        expect(route?.authorize).toEqual({ anyRole: ['isSysadmin', 'isBoardMember'] });
        expect(route?.envelope).toBe('conflicts');
        expect(route?.returns).toEqual(['TrustedAdultViewerConflict']);
    });

    it.each(['isSysadmin', 'isBoardMember'])('sends %s the flag per link and drops anything else', (role) => {
        const view = getRoute(ENDPOINT)?.orderedView.find(([r]) => r === role)?.[1];
        expect(view).toBeDefined();
        const rows = [
            { trustedAdultId: 1, conflict: true, email: 'spouse@example.com' },
            { trustedAdultId: 2, conflict: false },
        ];
        expect(stripBag({ TrustedAdultViewerConflict: rows }, view!, ctx)).toEqual({
            TrustedAdultViewerConflict: [{ trustedAdultId: 1, conflict: true }, { trustedAdultId: 2, conflict: false }],
        });
    });
});
