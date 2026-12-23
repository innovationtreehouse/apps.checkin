/**
 * @jest-environment node
 *
 * Registry shape for the facility visit log and its count: who is admitted and which
 * models each response may carry, including the event attended and the close that ended a visit.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { getRoute } from '@/security/core';
import { handler } from '@/security/handler';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;

describe('facility visits registry', () => {
    it('admits sysadmin and board, and returns the event and the close with its closer', () => {
        const route = getRoute('GET /api/facility/visits');
        expect(route?.authorize).toEqual({ anyRole: ['isSysadmin', 'isBoardMember'] });
        expect(route?.envelope).toBe('visits');
        expect(route?.returns).toEqual(['Visit', 'Person', 'Event', 'FacilityClose']);
        expect(route?.orderedView.map(([role]) => role)).toEqual(['isSysadmin', 'isBoardMember']);
        for (const [, tokens] of route?.orderedView ?? []) {
            expect(tokens).toContain('everyones:internal');
        }
    });
});

describe('facility visit count', () => {
    const COUNT = 'GET /api/facility/visits/count';

    async function call(claims: Record<string, unknown> | null) {
        mockSession.mockResolvedValue(claims && { user: { id: 5, ...claims }, expires: '2099-01-01' });
        const impl = jest.fn(async () => ({ VisitCount: { total: 134, personId: 7 } }));
        const res = await handler(COUNT, impl)(new NextRequest('http://localhost/api/facility/visits/count'));
        return { res, impl };
    }

    it.each(['isSysadmin', 'isBoardMember'])('gives %s the total and nothing else', async (role) => {
        const { res } = await call({ [role]: true });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ total: 134 });
    });

    it.each([
        ['nobody signed in', null, 401],
        ['operations', { isOperations: true }, 403],
        ['a keyholder', { isKeyholder: true }, 403],
        ['finance', { isFinance: true }, 403],
        ['a person with no role', {}, 403],
    ] as const)('refuses %s without running the count', async (_who, claims, status) => {
        const { res, impl } = await call(claims);
        expect(res.status).toBe(status);
        expect(impl).not.toHaveBeenCalled();
    });

    it('admits exactly who reads the log', () => {
        expect(getRoute(COUNT)?.authorize).toEqual(getRoute('GET /api/facility/visits')?.authorize);
    });
});
