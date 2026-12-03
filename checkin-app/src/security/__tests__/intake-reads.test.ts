/**
 * @jest-environment node
 */
/**
 * Admission and view for the two reads of the membership intake state, GET
 * /api/household/intake and GET /api/membership (registry.ts). Each admission
 * case sends a request through handler() with the real authenticateRequest;
 * only next-auth's getServerSession is stubbed (jest.setup.js mocks it). A
 * refused caller never reaches the impl. The view needs the caller's
 * led-household roster from the database, so its cases strip a bag against a
 * hand-built caller context instead.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { classifications, getRoute, type Models, type Role, type Token } from '@/security/core';
import { handler, type ModelBag } from '@/security/handler';
import { stripBag } from '@/security/stripper';
import { resolveAccess, type CallerContext } from '@/security/access-resolvers';
import { rowRecords, viewedRecords } from '@/security/financeView';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;

const INTAKE = 'GET /api/household/intake';
const MEMBERSHIP = 'GET /api/membership';
const ENDPOINTS = [INTAKE, MEMBERSHIP] as const;

// Household 7 is the caller (5, a lead), the second lead (6) and a child (9).
const SELF = 5;
const HH = 7;
const OTHER_HH = 8;

const lead = (id: number, name: string) => ({
    id,
    name,
    email: `${name.toLowerCase()}@x.test`,
    dob: '1985-04-02',
    over25: false,
    allergies: 'Peanuts',
});
const child = { id: 9, name: 'Kit', email: null, dob: '2015-06-01', over25: false, allergies: 'None' };
const nameOnly = (m: { id: number; name: string }) => ({ id: m.id, name: m.name });

const household = {
    id: HH,
    name: 'Rivera',
    line1: '1 Elm St',
    line2: null,
    city: 'Springfield',
    state: 'OR',
    postalCode: '97477',
    emergencyContactName: 'Ana Rivera',
    emergencyContactPhone: '555-0101',
    emergencyContactEmail: 'ana@x.test',
};
const application = { householdId: HH, id: 40, kind: 'INITIAL', status: 'PENDING_EXTERNAL_ACTION', isPaymentPlanRequested: true };
const external = {
    householdId: HH,
    contractSigned: false,
    contractStarted: true,
    checkStarted: false,
    bgCleared: false,
    deepLinkUrl: 'https://consent.example/start',
    signerName: 'Lee Rivera',
    contractSignedAt: null,
};
const personAgreement = { personId: SELF, id: 41, started: true, membershipYear: 2026 };
const householdResign = { householdId: HH, id: 42, started: true };
const ownBackgroundCheck = { personId: SELF, checkStarted: false, deepLinkUrl: 'https://consent.example/start' };

const state = {
    personId: SELF,
    hasHousehold: true,
    isLead: true,
    hasAdultLead: true,
    membershipStatus: 'NONE',
    membershipLapsed: false,
    mayOpenRenewal: false,
    renewalNotOpenNotice: null,
    hasEmergencyContact: true,
    process: application,
    external,
    personAgreement,
    householdResign,
    ownBackgroundCheck,
    household,
    primaryParent: lead(SELF, 'Lee'),
    secondaryParent: lead(6, 'Sam'),
    children: [child],
};

type Claims = { householdId?: number; householdLead?: boolean; isSysadmin?: boolean; isBoardMember?: boolean };

function signIn(claims: Claims | null) {
    if (!claims) {
        mockSession.mockResolvedValue(null);
        return;
    }
    mockSession.mockResolvedValue({
        user: {
            id: SELF,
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

function ctx(opts: Partial<CallerContext> = {}): CallerContext {
    return {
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
        ...opts,
    };
}

// A lead holds the household roster; any other member, sysadmin or not, holds an empty one.
const managerCtx = ctx({ selfId: SELF, householdId: HH, ledHouseholdMemberIds: new Set([5, 6, 9]) });
const memberCtx = ctx({ selfId: SELF, householdId: HH });

function viewOf(endpoint: string, role: Role): readonly Token[] {
    const entry = getRoute(endpoint)?.orderedView.find(([r]) => r === role);
    if (!entry) throw new Error(`no ${role} view on ${endpoint}`);
    return entry[1];
}

function strip(endpoint: string, role: Role, caller: CallerContext, body: unknown): unknown {
    return stripBag({ IntakeState: body }, viewOf(endpoint, role), caller).IntakeState;
}

async function admitsKiosk(endpoint: string): Promise<boolean> {
    const route = getRoute(endpoint);
    if (!route) throw new Error(`no registry entry for ${endpoint}`);
    return (await resolveAccess(route.authorize, { auth: { type: 'kiosk' }, params: {}, callerContext: ctx({ isKiosk: true }) })).allowed;
}

function tierOf(model: Models, field: string): unknown {
    return (classifications[model] as Record<string, unknown>)[field];
}

beforeEach(() => mockSession.mockReset());

describe('both intake reads', () => {
    it('share one gate, envelope, model set and view', () => {
        const [a, b] = ENDPOINTS.map(e => getRoute(e));
        expect(a?.authorize).toBe('authenticated');
        expect(b?.authorize).toBe(a?.authorize);
        expect(b?.envelope).toBe(a?.envelope);
        expect(b?.returns).toEqual(a?.returns);
        expect(b?.orderedView).toEqual(a?.orderedView);
    });

    it('grants the emergency contact, the payment-plan flag and members’ private fields only to the lead view', () => {
        const leadOnly: readonly Token[] = [
            'their_households:personal', 'their_households:hardship',
            'led_households:pii', 'led_households:personal', 'led_households:internal',
        ];
        for (const endpoint of ENDPOINTS) {
            const view = getRoute(endpoint)?.orderedView ?? [];
            expect(view.map(([role]) => role)).toEqual(['householdLead', 'authenticated']);
            for (const token of leadOnly) {
                expect(view.filter(([, tokens]) => tokens.includes(token)).map(([role]) => role)).toEqual(['householdLead']);
            }
        }
    });
});

describe.each(ENDPOINTS)('%s', (endpoint) => {
    it('401s a signed-out caller', async () => {
        const { res, impl } = await call(endpoint, null, { IntakeState: state });
        expect(res.status).toBe(401);
        expect(impl).not.toHaveBeenCalled();
    });

    it('refuses a kiosk', async () => {
        expect(await admitsKiosk(endpoint)).toBe(false);
    });

    it('lets a household lead read the state in its current shape', () => {
        expect(strip(endpoint, 'householdLead', managerCtx, state)).toEqual(state);
    });

    it('gives a sysadmin who is not a lead no lead rights, even with the household roster', () => {
        const asSysadmin = { ...state, isLead: false };
        const {
            emergencyContactName: _n,
            emergencyContactPhone: _p,
            emergencyContactEmail: _e,
            ...address
        } = household;
        const { isPaymentPlanRequested: _f, ...status } = application;
        expect(strip(endpoint, 'authenticated', managerCtx, asSysadmin)).toEqual({
            ...asSysadmin,
            household: address,
            process: status,
            primaryParent: nameOnly(asSysadmin.primaryParent),
            secondaryParent: nameOnly(asSysadmin.secondaryParent),
            children: asSysadmin.children.map(nameOnly),
        });
    });

    it('gives a member who is not a lead no sibling’s private field, no emergency contact and no payment-plan flag', () => {
        const asChild = { ...state, personId: SELF, isLead: false, primaryParent: null, secondaryParent: lead(6, 'Sam'), children: [lead(SELF, 'Lee')] };
        const {
            emergencyContactName: _n,
            emergencyContactPhone: _p,
            emergencyContactEmail: _e,
            ...address
        } = household;
        const { isPaymentPlanRequested: _f, ...status } = application;
        expect(strip(endpoint, 'authenticated', memberCtx, asChild)).toEqual({
            ...asChild,
            household: address,
            process: status,
            secondaryParent: nameOnly(lead(6, 'Sam')),
            children: [nameOnly(lead(SELF, 'Lee'))],
        });
    });

    it('keeps another household’s details and application from a lead', () => {
        const foreign = {
            ...state,
            household: { ...household, id: OTHER_HH },
            process: { ...application, householdId: OTHER_HH },
            external: { ...external, householdId: OTHER_HH },
            secondaryParent: lead(40, 'Pat'),
        };
        expect(strip(endpoint, 'householdLead', managerCtx, foreign)).toEqual({
            ...state,
            household: { id: OTHER_HH, name: 'Rivera' },
            process: { householdId: OTHER_HH, id: 40, kind: 'INITIAL' },
            external: { householdId: OTHER_HH, deepLinkUrl: 'https://consent.example/start' },
            secondaryParent: nameOnly(lead(40, 'Pat')),
        });
    });

    it('keeps another person’s own state, agreement and check from the caller', () => {
        const other = { ...state, personId: 6, personAgreement: { ...personAgreement, personId: 6 }, ownBackgroundCheck: { ...ownBackgroundCheck, personId: 6 } };
        const {
            hasAdultLead: _a,
            mayOpenRenewal: _m,
            hasEmergencyContact: _h,
            ...publicState
        } = other;
        expect(strip(endpoint, 'householdLead', managerCtx, other)).toEqual({
            ...publicState,
            personAgreement: { personId: 6, id: 41, membershipYear: 2026 },
            ownBackgroundCheck: { personId: 6, deepLinkUrl: 'https://consent.example/start' },
        });
    });

    it('keeps nothing sensitive on a row without its scope key', () => {
        const { personId: _s, ...keylessState } = state;
        const { id: _h, ...keylessHousehold } = household;
        const { householdId: _p, ...keylessProcess } = application;
        const out = strip(endpoint, 'householdLead', managerCtx, { ...keylessState, household: keylessHousehold, process: keylessProcess }) as Record<string, unknown>;
        expect(out.hasAdultLead).toBeUndefined();
        expect(out.hasEmergencyContact).toBeUndefined();
        expect(out.household).toEqual({ name: 'Rivera' });
        expect(out.process).toEqual({ id: 40, kind: 'INITIAL' });
    });

    it('shows a member of the household its re-sign and whether it has started', () => {
        const out = (role: Role, caller: CallerContext) =>
            (strip(endpoint, role, caller, state) as Record<string, unknown>).householdResign;
        expect(out('householdLead', managerCtx)).toEqual(householdResign);
        expect(out('authenticated', memberCtx)).toEqual(householdResign);
    });

    it('keeps whether another household’s re-sign has started from a viewer outside it', () => {
        const outsider = ctx({ selfId: SELF, householdId: OTHER_HH });
        for (const role of ['householdLead', 'authenticated'] as const) {
            const out = strip(endpoint, role, outsider, state) as Record<string, unknown>;
            expect(out.householdResign).toEqual({ householdId: HH, id: 42 });
        }
    });

    it('keeps whether the re-sign has started off a row without its household', () => {
        const { householdId: _h, ...keyless } = householdResign;
        const out = strip(endpoint, 'householdLead', managerCtx, { ...state, householdResign: keyless }) as Record<string, unknown>;
        expect(out.householdResign).toEqual({ id: 42 });
    });

    it('passes a household with no open re-sign through as null', () => {
        const out = strip(endpoint, 'householdLead', managerCtx, { ...state, householdResign: null }) as Record<string, unknown>;
        expect(out.householdResign).toBeNull();
    });

    it('drops a field the models do not declare', () => {
        const out = strip(endpoint, 'householdLead', managerCtx, {
            ...state,
            primaryParent: { ...lead(SELF, 'Lee'), lastBackgroundCheck: '2026-01-01' },
            process: { ...application, zohoEnvelopeId: 'env-1', shopifyInvoiceUrl: 'https://shop.example/inv' },
        });
        expect(out).toEqual(state);
    });

    it('logs no finance view of the caller’s own payment-plan flag', () => {
        const route = getRoute(endpoint);
        const bag = stripBag({ IntakeState: state }, viewOf(endpoint, 'householdLead'), managerCtx);
        expect(viewedRecords(bag, route?.financeView, managerCtx, {})).toEqual([]);
    });

    it('names the household’s application as the record the payment-plan flag belongs to', () => {
        const records = getRoute(endpoint)?.financeView?.records ?? [];
        expect(rowRecords('IntakeState', state, records, {})).toEqual([
            { ref: 'OrgMembershipProcess:40', fields: ['process.isPaymentPlanRequested'] },
        ]);
        expect(rowRecords('IntakeState', { ...state, process: null }, records, {})).toEqual([]);
    });
});

describe('intake model tiers', () => {
    it('keep each mirrored field at its source tier', () => {
        expect(tierOf('IntakeState', 'personId')).toBe(tierOf('Person', 'id'));
        expect(tierOf('IntakeState', 'hasHousehold')).toBe(tierOf('Person', 'householdId'));
        expect(tierOf('IntakeState', 'isLead')).toBe(tierOf('Person', 'isHouseholdLead'));
        expect(tierOf('IntakeState', 'hasAdultLead')).toBe(tierOf('Person', 'isDeclaredAdult'));
        expect(tierOf('IntakeState', 'membershipStatus')).toBe(tierOf('OrgMembership', 'status'));
        expect(tierOf('IntakeState', 'membershipLapsed')).toBe(tierOf('OrgMembership', 'status'));
        expect(tierOf('IntakeState', 'mayOpenRenewal')).toBe(tierOf('OrgMembershipProcess', 'status'));
        expect(tierOf('IntakeState', 'hasEmergencyContact')).toBe(tierOf('EmergencyContact', 'name'));

        for (const field of ['id', 'name', 'line1', 'line2', 'city', 'state', 'postalCode']) {
            expect([field, tierOf('IntakeHousehold', field)]).toEqual([field, tierOf('Household', field)]);
        }
        expect(tierOf('IntakeHousehold', 'emergencyContactName')).toBe(tierOf('EmergencyContact', 'name'));
        expect(tierOf('IntakeHousehold', 'emergencyContactPhone')).toBe(tierOf('EmergencyContact', 'phone'));
        expect(tierOf('IntakeHousehold', 'emergencyContactEmail')).toBe(tierOf('EmergencyContact', 'email'));

        for (const field of ['id', 'name', 'email', 'allergies']) {
            expect([field, tierOf('IntakeMember', field)]).toEqual([field, tierOf('Person', field)]);
        }
        expect(tierOf('IntakeMember', 'dob')).toBe(tierOf('Person', 'dateOfBirth'));
        expect(tierOf('IntakeMember', 'over25')).toBe(tierOf('Person', 'isDeclaredAdult'));

        for (const field of ['id', 'kind', 'status', 'isPaymentPlanRequested']) {
            expect([field, tierOf('IntakeProcess', field)]).toEqual([field, tierOf('OrgMembershipProcess', field)]);
        }
        expect(tierOf('IntakeProcess', 'householdId')).toBe(tierOf('Household', 'id'));

        expect(tierOf('IntakeExternal', 'householdId')).toBe(tierOf('Household', 'id'));
        expect(tierOf('IntakeExternal', 'contractSigned')).toBe(tierOf('OrgMembershipProcess', 'contractSignedAt'));
        expect(tierOf('IntakeExternal', 'contractSignedAt')).toBe(tierOf('OrgMembershipProcess', 'contractSignedAt'));
        expect(tierOf('IntakeExternal', 'contractStarted')).toBe(tierOf('OrgMembershipProcess', 'zohoEnvelopeId'));
        expect(tierOf('IntakeExternal', 'bgCleared')).toBe(tierOf('OrgMembershipProcess', 'bgClearedAt'));
        expect(tierOf('IntakeExternal', 'checkStarted')).toBe(tierOf('OrgMembershipProcess', 'status'));
        expect(tierOf('IntakeExternal', 'signerName')).toBe(tierOf('Person', 'email'));

        expect(tierOf('IntakePersonAgreement', 'personId')).toBe(tierOf('Person', 'id'));
        expect(tierOf('IntakePersonAgreement', 'id')).toBe(tierOf('OrgMembershipProcess', 'id'));
        expect(tierOf('IntakePersonAgreement', 'started')).toBe(tierOf('OrgMembershipProcess', 'zohoEnvelopeId'));
        expect(tierOf('IntakePersonAgreement', 'membershipYear')).toBe(tierOf('OrgMembershipProcess', 'membershipYear'));

        expect(tierOf('IntakeHouseholdResign', 'householdId')).toBe(tierOf('Household', 'id'));
        expect(tierOf('IntakeHouseholdResign', 'id')).toBe(tierOf('OrgMembershipProcess', 'id'));
        expect(tierOf('IntakeHouseholdResign', 'started')).toBe(tierOf('OrgMembershipProcess', 'zohoEnvelopeId'));

        expect(tierOf('IntakeOwnBackgroundCheck', 'personId')).toBe(tierOf('Person', 'id'));
        expect(tierOf('IntakeOwnBackgroundCheck', 'checkStarted')).toBe(tierOf('OrgMembershipProcess', 'status'));
    });
});
