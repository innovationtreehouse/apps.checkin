/**
 * @jest-environment node
 */
/**
 * Admission for the mail-alias routes, asserted on the registry entries in
 * registry/receipt.ts: FINANCE and the BOARD on anyone's, with the same
 * `everyones:pii` view; a receipt submitter on their own, `their_own` alone; and
 * FINANCE alone on the mail queue's list of waiting claims.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { allRoutes, getRoute } from '@/security/core';
import { handler } from '@/security/handler';
import { stripValue } from '@/security/stripper';
import type { CallerContext } from '@/security/access-resolvers';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;

const ALIAS_ROUTES = [
    'GET /api/finance/mail-aliases',
    'POST /api/finance/mail-aliases',
    'DELETE /api/finance/mail-aliases/[id]',
    'POST /api/finance/mail-aliases/[id]/approve',
];

function signIn(id: unknown, flags: Partial<Record<string, boolean>> = {}) {
    mockSession.mockResolvedValue({
        user: {
            id,
            isSysadmin: false,
            isBoardMember: false,
            isKeyholder: false,
            isBackgroundCheckReviewer: false,
            isOperations: false,
            isInventoryManager: false,
            isFinance: false,
            ...flags,
        },
        expires: '2099-01-01',
    });
}

function submitter(id: number) {
    mockSession.mockResolvedValue({ user: { id, isActiveOrgMember: true, ageBand: 'adult' }, expires: '2099-01-01' });
}

async function status(endpoint: string) {
    const [method, path] = endpoint.split(' ');
    const request = new NextRequest(`http://localhost${path.replace('[id]', '1')}`, { method });
    return (await handler(endpoint, async () => ({}))(request, { params: Promise.resolve({ id: '1' }) })).status;
}

beforeEach(() => mockSession.mockReset());

describe('mail-alias routes', () => {
    it('registers exactly the four routes', () => {
        const registered = [...allRoutes()].map(([e]) => e).filter((e) => e.includes('/api/finance/mail-aliases'));
        expect(registered.sort()).toEqual([...ALIAS_ROUTES].sort());
    });

    it.each(ALIAS_ROUTES)('%s is finance-or-board with the same pii view for both', (endpoint) => {
        const spec = getRoute(endpoint)!;
        expect(spec.authorize).toBe('finance-or-board');
        expect(spec.returns).toEqual(['PersonMailAlias']);
        expect(spec.orderedView.map(([role]) => role)).toEqual(['isFinance', 'isBoardMember']);
        const views = new Map(spec.orderedView);
        expect(views.get('isFinance')).toContain('everyones:pii');
        expect(views.get('isBoardMember')).toEqual(views.get('isFinance'));
        expect(spec.orderedView.flatMap(([, tokens]) => tokens).some((t) => t.startsWith('their_own'))).toBe(false);
    });

    it.each(ALIAS_ROUTES)('%s admits FINANCE and the BOARD and refuses everyone else', async (endpoint) => {
        for (const flags of [{ isFinance: true }, { isBoardMember: true }]) {
            signIn(5, flags);
            expect(await status(endpoint)).toBe(200);
        }
        for (const flags of [{}, { isSysadmin: true }, { isOperations: true }, { isKeyholder: true }]) {
            signIn(5, flags);
            expect({ flags, status: await status(endpoint) }).toEqual({ flags, status: 403 });
        }
        signIn(undefined, { isFinance: true });
        expect(await status(endpoint)).toBe(401);
    });
});

const OWN_ALIAS_ROUTES = [
    'GET /api/household/mail-aliases',
    'POST /api/household/mail-aliases',
    'DELETE /api/household/mail-aliases/[id]',
];
const CLAIMS_ROUTE = 'GET /api/receipts/mail-items/claims';

function selfCtx(selfId: number): CallerContext {
    return {
        selfId,
        householdId: 1,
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
}

describe('own mail-alias routes', () => {
    it('registers exactly the three routes', () => {
        const registered = [...allRoutes()].map(([e]) => e).filter((e) => e.includes('/api/household/mail-aliases'));
        expect(registered.sort()).toEqual([...OWN_ALIAS_ROUTES].sort());
    });

    it.each(OWN_ALIAS_ROUTES)('%s is receipt-submitter with a their_own view only', (endpoint) => {
        const spec = getRoute(endpoint)!;
        expect(spec.authorize).toBe('receipt-submitter');
        expect(spec.returns).toEqual(['PersonMailAlias']);
        const tokens = spec.orderedView.flatMap(([, t]) => t);
        expect(tokens.some((t) => t.startsWith('everyones') || t.startsWith('their_households') || t.startsWith('led_households'))).toBe(false);
        expect(tokens).toContain('their_own:pii');
    });

    it.each(OWN_ALIAS_ROUTES)('%s admits a receipt submitter and refuses a plain session', async (endpoint) => {
        submitter(5);
        expect(await status(endpoint)).toBe(200);
        signIn(5);
        expect(await status(endpoint)).toBe(403);
        signIn(undefined);
        expect(await status(endpoint)).toBe(401);
    });

    it("strips another person's alias and keeps the caller's own", () => {
        const tokens = new Map(getRoute('GET /api/household/mail-aliases')!.orderedView).get('authenticated')!;
        const alias = (personId: number) => ({ id: personId, personId, address: `a${personId}@example.com`, addedById: personId, createdAt: new Date(0), approvedAt: null });
        expect(stripValue('PersonMailAlias', alias(5), tokens, selfCtx(5))).toEqual(alias(5));
        const other = stripValue('PersonMailAlias', alias(6), tokens, selfCtx(5)) as Record<string, unknown>;
        expect(other.address).toBeUndefined();
        expect(other.personId).toBeUndefined();
    });
});

describe('mail queue claims route', () => {
    it('is FINANCE only, with the pii view', () => {
        const spec = getRoute(CLAIMS_ROUTE)!;
        expect(spec.authorize).toBe('finance');
        expect(spec.returns).toEqual(['PersonMailAlias']);
        expect(spec.orderedView.map(([role]) => role)).toEqual(['isFinance']);
        expect(new Map(spec.orderedView).get('isFinance')).toContain('everyones:pii');
    });

    it('admits FINANCE and refuses the BOARD and everyone else', async () => {
        signIn(5, { isFinance: true });
        expect(await status(CLAIMS_ROUTE)).toBe(200);
        for (const flags of [{}, { isBoardMember: true }, { isSysadmin: true }]) {
            signIn(5, flags);
            expect({ flags, status: await status(CLAIMS_ROUTE) }).toEqual({ flags, status: 403 });
        }
    });
});
