/**
 * @jest-environment node
 *
 * What the registry refuses at start-up, what it loads for a scope, and that a route
 * with no entry, or a finance view with nobody to record, answers no data.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import type { AuthResult } from '@/types/auth';
import { defineOutbound, defineRoute, financeViewErrors, getOutbound, getRoute, type RouteSpec } from '@/security/core';
import { handler } from '@/security/handler';
import { authenticateRequest } from '@/lib/auth';
import { recordFinanceViewCall } from '@/lib/finance/financeViewLog';

jest.mock('@/lib/auth', () => ({ authenticateRequest: jest.fn() }));
jest.mock('@/lib/finance/financeViewLog', () => ({
    ...jest.requireActual('@/lib/finance/financeViewLog'),
    recordFinanceViewCall: jest.fn(),
}));
// jest.setup.js stubs next/server down to NextResponse.json; the request class is the real one.
const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');

beforeEach(() => jest.clearAllMocks());

describe('registration', () => {
    it('refuses a role listed twice, whose second view would never apply', () => {
        const endpoint = 'GET /api/__test__/reg/twice';
        expect(() => defineRoute({
            endpoint,
            authorize: 'authenticated',
            envelope: null,
            returns: ['Person'],
            orderedView: [['authenticated', ['public']], ['authenticated', ['everyones:pii']]],
        })).toThrow("duplicate role 'authenticated'");
        expect(getRoute(endpoint)).toBeUndefined();
    });

    it('refuses a second outbound surface of the same name and keeps the first one\'s tiers', () => {
        const surface = '__test__.reg.outbound';
        defineOutbound({ surface, tiers: ['public'] });
        expect(() => defineOutbound({ surface, tiers: ['public', 'internal'] })).toThrow(`Duplicate outbound surface: ${surface}`);
        expect(getOutbound(surface)?.tiers).toEqual(['public']);
    });

    it.each([
        ['their_administered_participants:pii', 'administeredPrograms'],
        ['all_current_visitors:personal', 'activeVisitors'],
    ] as const)('loads what %s is checked against', (token, need) => {
        const endpoint = `GET /api/__test__/reg/needs-${need}`;
        defineRoute({ endpoint, authorize: 'authenticated', envelope: null, returns: ['Person'], orderedView: [['authenticated', [token]]] });
        expect(getRoute(endpoint)?.ctxNeeds[need]).toBe(true);
    });
});

describe('finance-view declarations', () => {
    const base: Pick<RouteSpec, 'endpoint' | 'orderedView' | 'returns'> = {
        endpoint: 'GET /api/__test__/reg/fv',
        orderedView: [['isBoardMember', ['everyones:internal', 'public']]],
        returns: ['Transaction'],
    };

    it('refuses ids on a list the model does not have', () => {
        expect(financeViewErrors({ ...base, financeView: { records: [{ key: 'Transaction', id: 'nope[].id', model: 'Transaction' }] } }))
            .toContain("Transaction: 'nope' is neither a relation nor a field of Transaction");
    });

    it.each([[['']], [['tab', 'tab']]])('refuses the query names %j', (query) => {
        expect(financeViewErrors({ ...base, financeView: { query } })).toContain('query names must be non-empty and distinct');
    });
});

describe('requests', () => {
    const request = () => new NextRequest('http://localhost/api/__test__/reg');
    beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
    afterEach(() => jest.restoreAllMocks());

    it('a route with no registry entry answers 500 without running its handler', async () => {
        const fn = jest.fn(async () => ({ Person: { id: 1 } }));
        const res = await handler('GET /api/__test__/reg/unregistered', fn)(request());
        expect(res.status).toBe(500);
        expect(fn).not.toHaveBeenCalled();
    });

    it('sends no marked finance field when there is no person to record as the viewer', async () => {
        const endpoint = 'GET /api/__test__/reg/kiosk-receipts';
        defineRoute({
            endpoint,
            authorize: 'kiosk',
            envelope: null,
            returns: ['ReceiptView'],
            orderedView: [['kiosk', ['everyones:internal', 'public']]],
            financeView: { records: [{ key: 'ReceiptView', id: 'id', model: 'Receipt' }] },
        });
        jest.mocked(authenticateRequest).mockResolvedValue({ type: 'kiosk' } as AuthResult);

        const res = await handler(endpoint, async () => ({ ReceiptView: [{ id: 'r1', receiptTotalCents: 98765 }] }))(request());

        expect(res.status).toBe(500);
        expect(JSON.stringify(await res.json())).not.toContain('98765');
        expect(recordFinanceViewCall).not.toHaveBeenCalled();
    });
});
