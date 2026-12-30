/**
 * @jest-environment node
 */
/** Admission and view for GET /api/settings/email/org-name: sysadmin and board read the org's public fields. */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { getRoute } from '@/security/core';
import { handler } from '@/security/handler';
import '@/security/registry';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;

const ENDPOINT = 'GET /api/settings/email/org-name';

async function call(claims: Record<string, boolean> | null) {
    mockSession.mockResolvedValue(claims && { user: { id: 5, ...claims }, expires: '2099-01-01' });
    const impl = jest.fn(async () => ({ Org: { name: 'Example Makerspace', unclassified: 'x' } }));
    const res = await handler(ENDPOINT, impl)(new NextRequest('http://localhost/api/settings/email/org-name'), { params: Promise.resolve({}) });
    return { res, impl };
}

describe(ENDPOINT, () => {
    it.each(['isSysadmin', 'isBoardMember'])('sends %s the name and nothing unclassified', async (role) => {
        const { res } = await call({ [role]: true });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ org: { name: 'Example Makerspace' } });
    });

    it.each([
        ['signed out', null, 401],
        ['a member', {}, 403],
        ['operations', { isOperations: true }, 403],
        ['finance', { isFinance: true }, 403],
    ])('refuses %s before the handler runs', async (_who, claims, status) => {
        const { res, impl } = await call(claims);
        expect(res.status).toBe(status);
        expect(impl).not.toHaveBeenCalled();
    });

    it('grants the public tier alone', () => {
        const route = getRoute(ENDPOINT);
        expect(route?.returns).toEqual(['Org']);
        expect(route?.orderedView).toEqual([['isSysadmin', ['public']], ['isBoardMember', ['public']]]);
    });
});
