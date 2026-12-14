/**
 * @jest-environment node
 */
/**
 * Admission and view for the Board's minimum raises
 * (GET/POST /api/settings/membership/agreement-minimum): the list reaches
 * sysadmin and board, the raise reaches the Board alone, and nothing a model
 * does not declare survives the stripper. Auth runs through the real
 * authenticateRequest; only next-auth's getServerSession is stubbed
 * (jest.setup.js mocks it). A refused caller never reaches the impl.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { getRoute, type Token } from '@/security/core';
import { handler, type ModelBag } from '@/security/handler';
import { classifications } from '@/security/agreementVersionSyntheticClassifications';
import { SCOPE_BINDINGS } from '@/security/scopeBindings';
import '@/security/registry';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;

const LIST = 'GET /api/settings/membership/agreement-minimum';
const RAISE = 'POST /api/settings/membership/agreement-minimum';
const URL = 'http://localhost/api/settings/membership/agreement-minimum';
const BOARD_VIEW: readonly Token[] = ['everyones:internal', 'public'];

type Flag = 'isFinance' | 'isBoardMember' | 'isInventoryManager' | 'isSysadmin' | 'isOperations' | 'isKeyholder' | 'isBackgroundCheckReviewer';
type Claims = Partial<Record<Flag, boolean>> & { isActiveOrgMember?: boolean; ageBand?: string; householdId?: number; householdLead?: boolean };

const change = {
    document: 'MEMBERSHIP',
    minimumVersion: 8,
    resignTiming: 'NEXT_RENEWAL',
    note: 'Section 4 now binds every adult',
    changedAt: '2026-12-01T00:00:00.000Z',
};
const raise = { changed: true, previousMinimumVersion: 7, requestsCancelled: 3, agreementsOpened: 40, change };

function signIn(claims: Claims | null) {
    if (!claims) {
        mockSession.mockResolvedValue(null);
        return;
    }
    mockSession.mockResolvedValue({
        user: {
            id: 5,
            isSysadmin: false,
            isBoardMember: false,
            isKeyholder: false,
            isBackgroundCheckReviewer: false,
            isOperations: false,
            isInventoryManager: false,
            isFinance: false,
            ...claims,
        },
        expires: '2099-01-01',
    });
}

async function call(endpoint: string, claims: Claims | null, bag: ModelBag) {
    signIn(claims);
    const impl = jest.fn(async () => bag);
    const method = endpoint.split(' ')[0];
    const res = await handler(endpoint, impl)(new NextRequest(URL, { method }), { params: Promise.resolve({}) });
    return { res, impl };
}

const listBag = (): ModelBag => ({ AgreementMinimumChangeRow: [{ ...change, changedById: 5 }] });
const raiseBag = (): ModelBag => ({ AgreementMinimumRaise: { ...raise, changedById: 5, change: { ...change, changedById: 5 } } });

const OUTSIDERS = [
    ['an operations volunteer', { isOperations: true }],
    ['a finance volunteer', { isFinance: true }],
    ['an inventory manager', { isInventoryManager: true }],
    ['a keyholder', { isKeyholder: true }],
    ['a background-check reviewer', { isBackgroundCheckReviewer: true }],
    ['a household lead', { isActiveOrgMember: true, ageBand: 'adult', householdId: 10, householdLead: true }],
    ['a person with no role', {}],
] as const;

beforeEach(() => mockSession.mockReset());

describe('agreement minimum routes', () => {
    it('tiers every field of a change and a raise internal, with no scope binding', () => {
        for (const model of ['AgreementMinimumChangeRow', 'AgreementMinimumRaise'] as const) {
            for (const [field, tier] of Object.entries(classifications[model])) {
                expect(`${model}.${field}:${tier}`).toBe(`${model}.${field}:internal`);
            }
            expect(SCOPE_BINDINGS).not.toHaveProperty(model);
        }
    });

    it('registers the change list for sysadmin and board', () => {
        const route = getRoute(LIST);
        expect(route?.authorize).toEqual({ anyRole: ['isSysadmin', 'isBoardMember'] });
        expect(route?.envelope).toBe('changes');
        expect(route?.returns).toEqual(['AgreementMinimumChangeRow']);
        expect(route?.orderedView).toEqual([
            ['isSysadmin', BOARD_VIEW],
            ['isBoardMember', BOARD_VIEW],
        ]);
    });

    it('registers the raise for the Board alone', () => {
        const route = getRoute(RAISE);
        expect(route?.authorize).toEqual({ anyRole: ['isBoardMember'] });
        expect(route?.envelope).toBeNull();
        expect(route?.returns).toEqual(['AgreementMinimumRaise', 'AgreementMinimumChangeRow']);
        expect(route?.orderedView).toEqual([['isBoardMember', BOARD_VIEW]]);
    });

    it.each([
        ['a sysadmin', { isSysadmin: true }],
        ['a Board member', { isBoardMember: true }],
    ] as const)('the change list reaches %s whole, with an undeclared key dropped', async (_who, claims) => {
        const { res } = await call(LIST, claims, listBag());
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ changes: [change] });
    });

    it.each(OUTSIDERS)('the change list 403s %s without running the impl', async (_who, claims) => {
        const { res, impl } = await call(LIST, claims, listBag());
        expect(res.status).toBe(403);
        expect(impl).not.toHaveBeenCalled();
    });

    it('a raise reaches the Board whole, with an undeclared key dropped', async () => {
        const { res } = await call(RAISE, { isBoardMember: true }, raiseBag());
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(raise);
    });

    it.each([['a sysadmin', { isSysadmin: true }], ...OUTSIDERS] as const)(
        'a raise 403s %s without running the impl',
        async (_who, claims) => {
            const { res, impl } = await call(RAISE, claims, raiseBag());
            expect(res.status).toBe(403);
            expect(impl).not.toHaveBeenCalled();
        },
    );

    it.each([LIST, RAISE])('%s 401s a signed-out caller', async (endpoint) => {
        const { res, impl } = await call(endpoint, null, {});
        expect(res.status).toBe(401);
        expect(impl).not.toHaveBeenCalled();
    });
});
