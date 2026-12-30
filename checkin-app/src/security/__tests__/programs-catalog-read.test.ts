/**
 * @jest-environment node
 */
/**
 * GET /api/programs, the public program catalog (registry.ts). Requests go
 * through handler() with the real authenticateRequest; only next-auth's
 * getServerSession is stubbed (jest.setup.js mocks it). Every caller, signed in
 * or not, gets the Program columns of tier `public`, `enrollmentClosedBy` and
 * `viewerAdministers`, as ProgramCatalogRow, and nothing else.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { classifications, getRoute } from '@/security/core';
import { handler, type ModelBag } from '@/security/handler';
import { stripValue } from '@/security/stripper';
import { resolveAccess, type CallerContext } from '@/security/access-resolvers';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;

const ENDPOINT = 'GET /api/programs';

// The columns the route selects for the catalog.
const CATALOG_FIELDS = [
    'id', 'name', 'leadMentorId', 'startAt', 'endAt', 'appliesToYear', 'phase',
    'enrollmentStatus', 'offSaleAt', 'orgMemberOnly', 'publiclyVisible', 'announceOnOpen',
    'minAge', 'maxAge', 'maxParticipants', 'orgMemberPriceCents', 'nonOrgMemberPriceCents',
    'shopifyProductId', 'shopifyVariantId', 'claimantShopifyProductId', 'claimantShopifyVariantId',
    'previousRunId', 'ongoing', 'reservationsEnabled', 'confirmationDeadline', 'confirmationReminderDays',
];

const ROW_FIELDS = [...CATALOG_FIELDS, 'enrollmentClosedBy', 'viewerAdministers'];

// A program row carrying a value for every classified column, the computed fields, the counts, and an unclassified `administratorIds`.
function fullRow(): Record<string, unknown> {
    const row: Record<string, unknown> = {};
    for (const field of Object.keys(classifications.Program)) row[field] = `${field}-value`;
    row.id = 11;
    row.leadMentorId = 5;
    row.leadMentorNotificationSettings = { emailOnEnroll: true };
    row.enrollmentClosedBy = 'FULL';
    row.viewerAdministers = true;
    row.administratorIds = [5, 9];
    row._count = { participants: 3, volunteers: 2, events: 4 };
    return row;
}

type Claims = { isSysadmin?: boolean; isBoardMember?: boolean };

function signIn(claims: Claims | null) {
    if (!claims) {
        mockSession.mockResolvedValue(null);
        return;
    }
    mockSession.mockResolvedValue({
        user: {
            id: 5,
            householdId: 7,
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

async function call(claims: Claims | null) {
    signIn(claims);
    const impl = jest.fn(async (): Promise<ModelBag> => ({ ProgramCatalogRow: [fullRow()] }));
    const req = new NextRequest('http://localhost/api/programs');
    const res = await handler(ENDPOINT, impl)(req, { params: Promise.resolve({}) });
    return { res, impl };
}

function ctx(opts: Partial<CallerContext> = {}): CallerContext {
    return {
        selfId: 5,
        householdId: 7,
        isKeyholder: false,
        isKiosk: false,
        programsLed: new Set([11]),
        programsCoreVolIn: new Set(),
        participantIdsInScopePrograms: new Set(),
        householdIdsInScopePrograms: new Set(),
        eventIdsInScopePrograms: new Set(),
        activeVisitorIds: new Set(),
        ledHouseholdMemberIds: new Set(),
        ...opts,
    };
}

beforeEach(() => mockSession.mockReset());

describe(`${ENDPOINT} entry`, () => {
    it('admits every caller and gives every view the public tier only', () => {
        const route = getRoute(ENDPOINT);
        expect(route?.authorize).toBe('public');
        expect(route?.orderedView).toEqual([['anyone', ['public']]]);
    });

    it('the public tier of Program is exactly the catalog columns', () => {
        const publicFields = Object.entries(classifications.Program)
            .filter(([, tier]) => tier === 'public')
            .map(([field]) => field);
        expect(publicFields.sort()).toEqual([...CATALOG_FIELDS].sort());
    });

    it('ProgramCatalogRow is the catalog columns at their Program tiers, plus a public enrollmentClosedBy and viewerAdministers', () => {
        const row = classifications.ProgramCatalogRow as Record<string, unknown>;
        expect(Object.keys(row).sort()).toEqual([...ROW_FIELDS].sort());
        for (const field of CATALOG_FIELDS) {
            expect(row[field]).toBe((classifications.Program as Record<string, unknown>)[field]);
        }
        expect(row.enrollmentClosedBy).toBe('public');
        expect(row.viewerAdministers).toBe('public');
    });
});

describe.each([
    ['an anonymous caller', null],
    ['a signed-in member', {}],
    ['a board member', { isBoardMember: true }],
    ['a sysadmin', { isSysadmin: true }],
] as const)('%s', (_label, claims) => {
    it('gets the catalog columns, enrollmentClosedBy, viewerAdministers and counts, and no personal, internal or unclassified field', async () => {
        const { res, impl } = await call(claims);
        expect(res.status).toBe(200);
        expect(impl).toHaveBeenCalledTimes(1);
        const [program] = (await res.json()) as Record<string, unknown>[];
        expect(Object.keys(program).sort()).toEqual([...ROW_FIELDS, '_count'].sort());
        expect(program.enrollmentClosedBy).toBe('FULL');
        expect(program.viewerAdministers).toBe(true);
        expect(program._count).toEqual({ participants: 3, volunteers: 2, events: 4 });
        expect(program).not.toHaveProperty('leadMentorNotificationSettings');
        expect(program).not.toHaveProperty('administratorIds');
    });
});

describe('leadMentorNotificationSettings', () => {
    it('is visible to no view, not even the lead mentor of the program', () => {
        for (const [, tokens] of getRoute(ENDPOINT)?.orderedView ?? []) {
            const stripped = stripValue('ProgramCatalogRow', fullRow(), tokens, ctx()) as Record<string, unknown>;
            expect(stripped).not.toHaveProperty('leadMentorNotificationSettings');
        }
    });
});

describe('on staging', () => {
    const ORIGINAL_ENV = process.env.CHECKIN_ENV;
    beforeEach(() => { process.env.CHECKIN_ENV = 'stg'; });
    afterEach(() => {
        if (ORIGINAL_ENV === undefined) delete process.env.CHECKIN_ENV;
        else process.env.CHECKIN_ENV = ORIGINAL_ENV;
    });

    it('401s an anonymous caller without reading the catalog', async () => {
        const { res, impl } = await call(null);
        expect(res.status).toBe(401);
        expect(impl).not.toHaveBeenCalled();
    });

    it('refuses a kiosk', async () => {
        const route = getRoute(ENDPOINT);
        if (!route) throw new Error(`no registry entry for ${ENDPOINT}`);
        const callerContext = ctx({ selfId: undefined, householdId: undefined, isKiosk: true, programsLed: new Set() });
        expect((await resolveAccess(route.authorize, { auth: { type: 'kiosk' }, params: {}, callerContext })).allowed).toBe(false);
    });
});
