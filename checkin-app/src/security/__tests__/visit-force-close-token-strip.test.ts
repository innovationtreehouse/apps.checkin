/**
 * @jest-environment node
 *
 * Visit.forceCloseToken is a capability token: no registered view, nor a view
 * holding every token, returns it — on a Visit row or nested under a Person.
 */
import '@/security/registry';
import { allRoutes, classifications, type Token } from '@/security/core';
import { stripValue } from '@/security/stripper';
import type { CallerContext } from '@/security/access-resolvers';

const SCOPES = [
    'everyones', 'their_own', 'their_households', 'led_households',
    'their_program_participants', 'their_program_households', 'keyholders',
    'all_current_visitors',
];
const EVERY_TOKEN = [
    'public', 'member',
    ...SCOPES.flatMap(s => ['pii', 'personal', 'internal', 'hardship', 'finance'].map(t => `${s}:${t}`)),
] as Token[];

// The caller holds every scope a row with id/personId/householdId/associatedEventId = 1 can grant.
const ctx: CallerContext = {
    selfId: 1,
    householdId: 1,
    isKeyholder: true,
    isKiosk: false,
    programsLed: new Set([1]),
    programsCoreVolIn: new Set([1]),
    participantIdsInScopePrograms: new Set([1]),
    householdIdsInScopePrograms: new Set([1]),
    eventIdsInScopePrograms: new Set([1]),
    activeVisitorIds: new Set([1]),
    ledHouseholdMemberIds: new Set([1]),
};

function fullRow(model: keyof typeof classifications): Record<string, unknown> {
    return Object.fromEntries(Object.keys(classifications[model]).map(field => [field, 1]));
}

const visit = { ...fullRow('Visit'), forceCloseToken: 'tok' };

const views = [
    ...[...allRoutes()].flatMap(([endpoint, spec]) =>
        spec.orderedView.map(([role, tokens]) => ({ label: `${endpoint} as ${role}`, tokens })),
    ),
    { label: 'maximal view', tokens: EVERY_TOKEN },
];

describe('Visit.forceCloseToken', () => {
    it('is classified secret', () => {
        expect(classifications.Visit.forceCloseToken).toBe('secret');
    });

    it('the maximal view returns the other internal Visit fields, so the sweep can see a leak', () => {
        const out = stripValue('Visit', visit, EVERY_TOKEN, ctx) as Record<string, unknown>;
        expect(out).toHaveProperty('forceCloseActorId');
        const person = stripValue('Person', { ...fullRow('Person'), visits: [visit] }, EVERY_TOKEN, ctx) as { visits: Record<string, unknown>[] };
        expect(person.visits[0]).toHaveProperty('forceCloseActorId');
    });

    it('is stripped under every view of every registered route', () => {
        const leaks: string[] = [];
        for (const { label, tokens } of views) {
            const row = stripValue('Visit', visit, tokens, ctx) as Record<string, unknown> | null;
            if (row && 'forceCloseToken' in row) leaks.push(`${label}: Visit`);
            const person = stripValue('Person', { ...fullRow('Person'), visits: [visit] }, tokens, ctx) as
                | { visits?: Record<string, unknown>[] }
                | null;
            if (person?.visits?.some(v => 'forceCloseToken' in v)) leaks.push(`${label}: Person.visits`);
        }
        expect(leaks).toEqual([]);
    });
});
