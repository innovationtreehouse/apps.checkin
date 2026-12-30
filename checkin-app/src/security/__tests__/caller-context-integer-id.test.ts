/**
 * @jest-environment node
 *
 * buildCallerContext reads the database only for a session whose id is an
 * integer; any other id gets the empty context, before any query runs.
 */
import { buildCallerContext } from '@/security/access-resolvers';
import type { CtxNeeds } from '@/security/core';
import type { AuthResult } from '@/types/auth';

const ALL_NEEDS: CtxNeeds = {
    programs: true,
    programHouseholds: true,
    programEvents: true,
    activeVisitors: true,
    ledHouseholdMembers: true,
    householdMembers: true,
    enrolledPrograms: true,
    administeredPrograms: true,
    administeredHouseholds: true,
};

function session(id: unknown): AuthResult {
    return {
        type: 'session',
        user: {
            id,
            householdId: 3,
            isSysadmin: false,
            isBoardMember: false,
            isKeyholder: true,
            isBackgroundCheckReviewer: false,
            isOperations: false,
            isInventoryManager: false,
        },
    } as AuthResult;
}

describe('buildCallerContext — caller id', () => {
    it.each([
        ['NaN', NaN],
        ['a fraction', 1.5],
        ['Infinity', Infinity],
        ['a numeric string', '7'],
        ['undefined', undefined],
    ])('gives %s the empty context', async (_label, id) => {
        const ctx = await buildCallerContext(session(id), ALL_NEEDS);
        expect(ctx.selfId).toBeUndefined();
        expect(ctx.householdId).toBeUndefined();
        expect(ctx.isKeyholder).toBe(false);
        expect(ctx.programsLed.size).toBe(0);
    });
});
