/**
 * @jest-environment node
 */
/**
 * Admission and view for the Board's list of paid applications with no year and
 * its set-year action (registry.ts): the Board reads the household, kind, paidAt,
 * order and offered years, and no hardship, personal or pii field; a signed-out
 * caller and every other role, sysadmin included, are refused before the route
 * runs. Auth runs through the real authenticateRequest; only next-auth's
 * getServerSession is stubbed (jest.setup.js mocks it).
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { getRoute } from '@/security/core';
import { handler, type ModelBag } from '@/security/handler';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;

const LIST = 'GET /api/membership-ops/applications-with-no-year';
const SET = 'POST /api/membership-ops/applications-with-no-year';

type Flag =
    | 'isFinance'
    | 'isBoardMember'
    | 'isInventoryManager'
    | 'isSysadmin'
    | 'isOperations'
    | 'isKeyholder'
    | 'isBackgroundCheckReviewer';
type Claims = Partial<Record<Flag, boolean>> & { isActiveOrgMember?: boolean; ageBand?: string };

function signIn(claims: Claims) {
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
    if (claims) signIn(claims);
    else mockSession.mockResolvedValue(null);
    const impl = jest.fn(async () => bag);
    const method = endpoint.split(' ')[0];
    const req = new NextRequest('http://localhost/api/membership-ops/applications-with-no-year', { method });
    const res = await handler(endpoint, impl)(req, { params: Promise.resolve({}) });
    return { res, impl };
}

const PAID_AT = '2025-07-30T15:00:00.000Z';

/** A row as a careless select might return it: the listed fields plus hardship, personal and checkout-link fields. */
const LIST_BAG: ModelBag = {
    OrgMembershipProcess: [
        {
            id: 12,
            kind: 'RENEWAL',
            paidAt: new Date(PAID_AT),
            shopifyOrderId: '777',
            isPaymentPlanRequested: true,
            scholarshipRequestKind: 'SCHOLARSHIP',
            paymentPlanYear: 2025,
            shopifyInvoiceUrl: 'https://shop.example/invoice/1',
            orgMembership: { household: { id: 40, name: 'Rivera', address: '1 Elm St' } },
        },
    ],
    MembershipYearVariant: [{ membershipYear: 2025 }],
};

const SET_BAG: ModelBag = { OrgMembershipProcess: { id: 12, appliesToYear: 2025, isPaymentPlanRequested: true } };

beforeEach(() => mockSession.mockReset());

describe('Applications-with-no-year routes', () => {
    it('are registered Board only, for the process, its household and the offered years', () => {
        expect(getRoute(LIST)?.authorize).toEqual({ anyRole: ['isBoardMember'] });
        expect(getRoute(LIST)?.returns).toEqual(['OrgMembershipProcess', 'OrgMembership', 'Household', 'MembershipYearVariant']);
        expect(getRoute(SET)?.authorize).toEqual({ anyRole: ['isBoardMember'] });
        expect(getRoute(SET)?.returns).toEqual(['OrgMembershipProcess']);
    });

    it('shows the Board the household, kind, paidAt, order and offered years, and no hardship or personal field', async () => {
        const { res } = await call(LIST, { isBoardMember: true }, LIST_BAG);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            OrgMembershipProcess: [
                { id: 12, kind: 'RENEWAL', paidAt: PAID_AT, shopifyOrderId: '777', orgMembership: { household: { id: 40, name: 'Rivera' } } },
            ],
            MembershipYearVariant: [{ membershipYear: 2025 }],
        });
    });

    it('answers a set with the id and year, and no hardship field', async () => {
        const { res } = await call(SET, { isBoardMember: true }, SET_BAG);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ id: 12, appliesToYear: 2025 });
    });

    describe.each([LIST, SET])('%s', (endpoint) => {
        const bag = endpoint === LIST ? LIST_BAG : SET_BAG;

        it.each([
            ['a sysadmin off the Board', { isSysadmin: true }],
            ['FINANCE', { isFinance: true }],
            ['a background-check reviewer', { isBackgroundCheckReviewer: true }],
            ['an inventory manager', { isInventoryManager: true }],
            ['an operations volunteer', { isOperations: true }],
            ['a keyholder', { isKeyholder: true }],
            ['an adult member', { isActiveOrgMember: true, ageBand: 'adult' }],
            ['a person with no role', {}],
        ] as const)('403s %s without running the route', async (_who, claims) => {
            const { res, impl } = await call(endpoint, claims, bag);
            expect(res.status).toBe(403);
            expect(impl).not.toHaveBeenCalled();
        });

        it('401s a signed-out caller without running the route', async () => {
            const { res, impl } = await call(endpoint, null, bag);
            expect(res.status).toBe(401);
            expect(impl).not.toHaveBeenCalled();
        });
    });
});
