/**
 * @jest-environment node
 */
/**
 * The household-lead-only gate and the two membership payment entries.
 * GET /api/membership/payment admits a lead of the caller's own household;
 * POST /api/membership/request-payment-plan admits a lead of the household of
 * the application the body's processId names. Neither admits a sysadmin or a
 * board member who isn't that lead.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import '@/security/registry';
import { defineFileRoute, defineRoute, getRoute, type Authorize, type Token } from '@/security/core';
import { handler } from '@/security/handler';
import { stripBag } from '@/security/stripper';
import { bodyIdField, resolveAccess, type CallerContext } from '@/security/access-resolvers';
import { classifications } from '@/security/membershipPaymentSyntheticClassifications';
import { classifications as schema } from '@/security/generated/classifications';
import { authenticateRequest } from '@/lib/auth';
import prisma from '@/lib/prisma';
import type { AuthResult, AuthenticatedUser } from '@/types/auth';

jest.mock('@/lib/auth', () => ({ authenticateRequest: jest.fn() }));
const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockAuth = authenticateRequest as jest.MockedFunction<typeof authenticateRequest>;

const PAYMENT = 'GET /api/membership/payment';
const REQUEST = 'POST /api/membership/request-payment-plan';

type DbPerson = { householdId: number | null; isHouseholdLead: boolean };

// Leadership as the database holds it. The session flags below say nothing about leadership.
const PEOPLE: Record<number, DbPerson> = {
    1: { householdId: 10, isHouseholdLead: true },   // lead of household 10
    2: { householdId: 10, isHouseholdLead: false },  // non-lead member of household 10
    3: { householdId: 10, isHouseholdLead: false },  // sysadmin, member of household 10, not its lead
    4: { householdId: 10, isHouseholdLead: false },  // board member, member of household 10, not its lead
    5: { householdId: null, isHouseholdLead: false }, // no household
    6: { householdId: 20, isHouseholdLead: true },   // lead of household 20
    7: { householdId: null, isHouseholdLead: false }, // sysadmin and board member with no household
};

// Application 100 belongs to household 10; 101 is a PERSON_BG process, which has no membership.
const PROCESSES: Record<number, { orgMembership: { householdId: number } | null }> = {
    100: { orgMembership: { householdId: 10 } },
    101: { orgMembership: null },
};

const personFindUnique = jest.fn(async ({ where }: { where: { id: number } }) => PEOPLE[where.id] ?? null);
const processFindUnique = jest.fn(async ({ where }: { where: { id: number } }) => PROCESSES[where.id] ?? null);

beforeAll(() => {
    Object.assign(prisma.person, { findUnique: personFindUnique });
    Object.assign(prisma.orgMembershipProcess, { findUnique: processFindUnique });
});

const noFlags: AuthenticatedUser = {
    id: 0,
    email: 'caller@x.test',
    isSysadmin: false,
    isBoardMember: false,
    isKeyholder: false,
    isBackgroundCheckReviewer: false,
    isOperations: false,
    isInventoryManager: false,
    isFinance: false,
};

const CALLERS = {
    lead: { ...noFlags, id: 1, householdId: 10, householdLead: true },
    member: { ...noFlags, id: 2, householdId: 10 },
    sysadmin: { ...noFlags, id: 3, householdId: 10, isSysadmin: true },
    board: { ...noFlags, id: 4, householdId: 10, isBoardMember: true },
    noHousehold: { ...noFlags, id: 5 },
    otherLead: { ...noFlags, id: 6, householdId: 20, householdLead: true },
    adminNoHousehold: { ...noFlags, id: 7, isSysadmin: true, isBoardMember: true },
} satisfies Record<string, AuthenticatedUser>;

const session = (user: AuthenticatedUser): AuthResult => ({ type: 'session', user });

const callerContext: CallerContext = {
    selfId: undefined,
    householdId: undefined,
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

function spec(endpoint: string) {
    const route = getRoute(endpoint);
    if (!route) throw new Error(`no registry entry for ${endpoint}`);
    return route;
}

async function admits(authorize: Authorize, auth: AuthResult, body?: unknown): Promise<boolean> {
    return (await resolveAccess(authorize, { auth, params: {}, callerContext, body })).allowed;
}

function tokensFor(endpoint: string): readonly Token[] {
    const entry = spec(endpoint).orderedView.find(([r]) => r === 'authenticated');
    if (!entry) throw new Error(`${endpoint} has no authenticated view`);
    return entry[1];
}

describe('registration', () => {
    it('gates the payment read on the caller’s own household', () => {
        expect(spec(PAYMENT).authorize).toBe('household-lead-only');
    });

    it('gates the request on the household of the body’s processId', () => {
        expect(spec(REQUEST).authorize).toEqual({ householdLeadOnly: { application: { body: 'processId' } } });
    });

    it('refuses the body form on a GET, which has no body', () => {
        const authorize: Authorize = { householdLeadOnly: { application: { body: 'processId' } } };
        expect(() => defineRoute({ endpoint: 'GET /api/test/body-gate', authorize, envelope: null, orderedView: [] }))
            .toThrow('a GET has no body');
        expect(() => defineFileRoute({ endpoint: 'GET /api/test/body-gate-file', authorize, orderedView: [], file: { model: 'Person', field: 'name' } }))
            .toThrow('a GET has no body');
        expect(getRoute('GET /api/test/body-gate')).toBeUndefined();
    });
});

describe('bodyIdField', () => {
    it.each([
        [{ processId: 100 }, 100],
        [{ processId: '100' }, 100],
        [{ processId: '0100' }, 100],
    ])('reads %j as %p', (body, id) => {
        expect(bodyIdField(body, 'processId')).toBe(id);
    });

    // Each of these is a value another parser could read as a different id (parseInt('1e1') is 1).
    it.each([
        [{ processId: '1e1' }],
        [{ processId: '0x10' }],
        [{ processId: '12abc' }],
        [{ processId: ' 12' }],
        [{ processId: 12.5 }],
        [{ processId: 0 }],
        [{ processId: -1 }],
        [{ processId: Number.MAX_SAFE_INTEGER + 2 }],
        [{ processId: null }],
        [{ processId: [100] }],
        [{}],
        [null],
        ['100'],
        [undefined],
    ])('reads %j as no id', (body) => {
        expect(bodyIdField(body, 'processId')).toBeNull();
    });
});

describe("'household-lead-only' (the caller's own household)", () => {
    it('admits a lead', async () => {
        expect(await admits('household-lead-only', session(CALLERS.lead))).toBe(true);
    });

    it.each([
        ['a non-lead member', CALLERS.member],
        ['a sysadmin who is not a lead', CALLERS.sysadmin],
        ['a board member who is not a lead', CALLERS.board],
        ['a user with no household', CALLERS.noHousehold],
        ['a sysadmin and board member with no household', CALLERS.adminNoHousehold],
    ])('refuses %s', async (_label, user) => {
        expect(await admits('household-lead-only', session(user))).toBe(false);
    });

    it('reads leadership from the database, not the session', async () => {
        expect(await admits('household-lead-only', session({ ...CALLERS.member, householdLead: true }))).toBe(false);
        expect(await admits('household-lead-only', session({ ...CALLERS.lead, householdLead: false }))).toBe(true);
    });

    it('refuses a kiosk and an unauthenticated caller', async () => {
        expect(await admits('household-lead-only', { type: 'kiosk' } as AuthResult)).toBe(false);
        expect(await admits('household-lead-only', { type: 'unauthenticated' })).toBe(false);
    });
});

describe('householdLeadOnly (the household of the target application)', () => {
    const target: Authorize = { householdLeadOnly: { application: { body: 'processId' } } };

    it('admits a lead of the application’s household', async () => {
        expect(await admits(target, session(CALLERS.lead), { processId: 100 })).toBe(true);
    });

    it.each([
        ['a non-lead member', CALLERS.member],
        ['a lead of another household', CALLERS.otherLead],
        ['a sysadmin who is not a lead', CALLERS.sysadmin],
        ['a board member who is not a lead', CALLERS.board],
        ['a user with no household', CALLERS.noHousehold],
        ['a sysadmin and board member with no household', CALLERS.adminNoHousehold],
    ])('refuses %s', async (_label, user) => {
        expect(await admits(target, session(user), { processId: 100 })).toBe(false);
    });

    it.each([
        ['an application that does not exist', { processId: 999 }],
        ['an application with no membership', { processId: 101 }],
        ['no processId', {}],
        ['an unreadable processId', { processId: '1e2' }],
        ['no body', undefined],
    ])('refuses a lead naming %s', async (_label, body) => {
        expect(await admits(target, session(CALLERS.lead), body)).toBe(false);
    });

    it('refuses a kiosk and an unauthenticated caller', async () => {
        expect(await admits(target, { type: 'kiosk' } as AuthResult, { processId: 100 })).toBe(false);
        expect(await admits(target, { type: 'unauthenticated' }, { processId: 100 })).toBe(false);
    });
});

describe('through handler()', () => {
    const ran = jest.fn();

    beforeEach(() => ran.mockReset());

    const paymentLink = { amountCents: 5000, checkoutUrl: 'https://shop.example/cart/1:1?discount=VOL', financeContactEmail: 'finance@x.test' };
    const GET = handler(PAYMENT, async () => {
        ran();
        return { MembershipPaymentLink: { ...paymentLink, processId: 100, volunteerFamilyDiscountCode: 'VOL' } };
    });
    const POST = handler(REQUEST, async ({ req }) => {
        ran(await req.json());
        return { PaymentPlanRequestResult: { success: true, isPaymentPlanRequested: true } };
    });

    const getPayment = () => GET(new NextRequest('http://localhost/api/membership/payment'));
    const postRequest = (body: string) =>
        POST(new NextRequest('http://localhost/api/membership/request-payment-plan', { method: 'POST', body }));

    it('serves a lead the payment link, with no field the model does not declare', async () => {
        mockAuth.mockResolvedValue(session(CALLERS.lead));
        const res = await getPayment();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(paymentLink);
    });

    it.each([
        ['a sysadmin who is not a lead', CALLERS.sysadmin],
        ['a board member who is not a lead', CALLERS.board],
        ['a non-lead member', CALLERS.member],
        ['a user with no household', CALLERS.noHousehold],
    ])('refuses %s the payment link with 403, the handler never run', async (_label, user) => {
        mockAuth.mockResolvedValue(session(user));
        expect((await getPayment()).status).toBe(403);
        expect(ran).not.toHaveBeenCalled();
    });

    it('admits a lead’s request and leaves the body for the handler to read', async () => {
        mockAuth.mockResolvedValue(session(CALLERS.lead));
        const res = await postRequest(JSON.stringify({ processId: 100, kind: 'SCHOLARSHIP' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true });
        expect(ran).toHaveBeenCalledWith({ processId: 100, kind: 'SCHOLARSHIP' });
    });

    it.each([
        ['a lead of another household', CALLERS.otherLead],
        ['a sysadmin who is not a lead', CALLERS.sysadmin],
        ['a board member who is not a lead', CALLERS.board],
    ])('refuses %s the request with 403, the handler never run', async (_label, user) => {
        mockAuth.mockResolvedValue(session(user));
        expect((await postRequest(JSON.stringify({ processId: 100 }))).status).toBe(403);
        expect(ran).not.toHaveBeenCalled();
    });

    it('refuses a body that is not JSON with 403', async () => {
        mockAuth.mockResolvedValue(session(CALLERS.lead));
        expect((await postRequest('processId=100')).status).toBe(403);
        expect(ran).not.toHaveBeenCalled();
    });

    it('refuses an unauthenticated caller with 401', async () => {
        mockAuth.mockResolvedValue({ type: 'unauthenticated' });
        expect((await getPayment()).status).toBe(401);
        expect((await postRequest(JSON.stringify({ processId: 100 }))).status).toBe(401);
        expect(ran).not.toHaveBeenCalled();
    });
});

describe('response models', () => {
    it('pins MembershipPaymentLink to its BoardSettings tiers', () => {
        expect(classifications.MembershipPaymentLink).toEqual({
            amountCents: schema.BoardSettings.standardMembershipFeeCents,
            checkoutUrl: schema.BoardSettings.volunteerFamilyDiscountCode,
            unavailable: schema.OrgMembershipProcess.membershipYear,
            financeContactEmail: schema.BoardSettings.financeContactEmail,
        });
        expect(schema.BoardSettings.volunteerMembershipFeeCents).toBe(schema.BoardSettings.standardMembershipFeeCents);
    });

    it('strips the payment link to its declared fields', () => {
        const row = { amountCents: 5000, checkoutUrl: 'https://shop.example/c', financeContactEmail: 'f@x.test', processId: 100 };
        const stripped = stripBag({ MembershipPaymentLink: row }, tokensFor(PAYMENT), callerContext);
        expect(stripped.MembershipPaymentLink).toEqual({ amountCents: 5000, checkoutUrl: 'https://shop.example/c', financeContactEmail: 'f@x.test' });
    });

    it("keeps the reason a payment link is unavailable, which names only the application's year", () => {
        const row = { amountCents: 5000, checkoutUrl: null, unavailable: 'Payment for 2026-2027 isn\'t available right now. Please contact the Board.', financeContactEmail: null };
        const stripped = stripBag({ MembershipPaymentLink: row }, tokensFor(PAYMENT), callerContext);
        expect(stripped.MembershipPaymentLink).toEqual(row);
    });

    it('drops the checkout link from a view without the internal tier', () => {
        const row = { amountCents: 5000, checkoutUrl: 'https://shop.example/c', financeContactEmail: 'f@x.test' };
        const stripped = stripBag({ MembershipPaymentLink: row }, ['public'], callerContext);
        expect(stripped.MembershipPaymentLink).toEqual({ amountCents: 5000, financeContactEmail: 'f@x.test' });
    });

    it('strips the request result to success alone', () => {
        const stripped = stripBag({ PaymentPlanRequestResult: { success: true, householdId: 10 } }, tokensFor(REQUEST), callerContext);
        expect(stripped.PaymentPlanRequestResult).toEqual({ success: true });
    });
});
