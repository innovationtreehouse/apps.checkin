/**
 * @jest-environment node
 */
/**
 * Admission and view for the outreach send panel (registry.ts). Each case sends a request through handler() with the
 * real authenticateRequest; only next-auth's getServerSession is stubbed
 * (jest.setup.js mocks it). A refused caller never reaches the impl.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { classifications, getRoute, type Models } from '@/security/core';
import { handler, type ModelBag } from '@/security/handler';
import { resolveAccess, type CallerContext } from '@/security/access-resolvers';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;

const OUTREACH = 'GET /api/outreach/status';

type Flag = 'isFinance' | 'isBoardMember' | 'isInventoryManager' | 'isSysadmin' | 'isOperations' | 'isKeyholder' | 'isBackgroundCheckReviewer';
type Claims = Partial<Record<Flag, boolean>> & { householdId?: number; householdLead?: boolean };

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
    const req = new NextRequest(`http://localhost${endpoint.slice('GET '.length)}`);
    const res = await handler(endpoint, impl)(req, { params: Promise.resolve({}) });
    return { res, impl };
}

const kioskContext = (): CallerContext => ({
    isKeyholder: false,
    isKiosk: true,
    programsLed: new Set(),
    programsCoreVolIn: new Set(),
    participantIdsInScopePrograms: new Set(),
    householdIdsInScopePrograms: new Set(),
    eventIdsInScopePrograms: new Set(),
    activeVisitorIds: new Set(),
    ledHouseholdMemberIds: new Set(),
});

async function admitsKiosk(endpoint: string): Promise<boolean> {
    const route = getRoute(endpoint);
    if (!route) throw new Error(`no registry entry for ${endpoint}`);
    return (await resolveAccess(route.authorize, { auth: { type: 'kiosk' }, params: {}, callerContext: kioskContext() })).allowed;
}

function tierOf(model: Models, field: string): unknown {
    return (classifications[model] as Record<string, unknown>)[field];
}

beforeEach(() => mockSession.mockReset());

describe(OUTREACH, () => {
    const send = (id: number, completedAt: string | null) => ({
        id,
        emailType: 'opening',
        audience: 'opening',
        senderId: 2,
        startedAt: '2026-11-01T10:00:00.000Z',
        completedAt,
        counts: { queued: 0, sent: 10, failed: 1, skipped_denied: 0, skipped_not_member: 2, skipped_not_audience: 0, sending: 0, stuck: 1, dismissed: 1, total: 15 },
    });
    const status = { inFlight: null, lastCompleted: send(4, '2026-11-01T11:00:00.000Z') };

    it.each([
        ['BOARD', { isBoardMember: true }],
        ['a sysadmin', { isSysadmin: true }],
        ['an operations volunteer', { isOperations: true }],
    ] as const)('lets %s read the panel in its current shape', async (_who, claims) => {
        const { res } = await call(OUTREACH, claims, { OutreachStatus: status });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(status);
    });

    it.each([
        ['a keyholder', { isKeyholder: true }],
        ['FINANCE', { isFinance: true }],
        ['a background-check reviewer', { isBackgroundCheckReviewer: true }],
        ['an inventory manager', { isInventoryManager: true }],
        ['a household lead', { householdId: 7, householdLead: true }],
        ['a person with no role', {}],
    ] as const)('403s %s without running the impl', async (_who, claims) => {
        const { res, impl } = await call(OUTREACH, claims, { OutreachStatus: status });
        expect(res.status).toBe(403);
        expect(impl).not.toHaveBeenCalled();
    });

    it('401s a signed-out caller', async () => {
        const { res, impl } = await call(OUTREACH, null, { OutreachStatus: status });
        expect(res.status).toBe(401);
        expect(impl).not.toHaveBeenCalled();
    });

    it('refuses a kiosk', async () => {
        expect(await admitsKiosk(OUTREACH)).toBe(false);
    });

    it("drops a send's recipient rows, which it does not declare", async () => {
        const { res } = await call(OUTREACH, { isBoardMember: true }, {
            OutreachStatus: { ...status, inFlight: { ...send(5, null), items: [{ personId: 20, email: 'lee@x.test' }] } },
        });
        expect(await res.json()).toEqual({ ...status, inFlight: send(5, null) });
    });

    it('keeps each field at its source tier', () => {
        for (const field of ['id', 'emailType', 'audience', 'senderId', 'startedAt', 'completedAt']) {
            expect([field, tierOf('OutreachSend', field)]).toEqual([field, tierOf('BulkSend', field)]);
        }
        for (const field of ['queued', 'sent', 'failed', 'skipped_denied', 'skipped_not_member', 'skipped_not_audience', 'sending', 'stuck', 'dismissed', 'total']) {
            expect([field, tierOf('OutreachSendCounts', field)]).toEqual([field, tierOf('BulkSendItem', 'status')]);
        }
        for (const field of ['stuck', 'dismissed']) {
            expect([field, tierOf('OutreachSendCounts', field)]).toEqual([field, tierOf('EmailOutbox', 'status')]);
        }
    });
});
