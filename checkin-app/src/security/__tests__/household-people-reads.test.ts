/**
 * @jest-environment node
 */
/**
 * Admission and view for the household self-service reads (emergency contacts,
 * visits, onboarding status) and the staff people search (registry.ts). Each
 * admission case sends a request through handler() with the real
 * authenticateRequest; only next-auth's getServerSession is stubbed
 * (jest.setup.js mocks it). A refused caller never reaches the impl. The visits
 * view needs the caller's led-household roster from the database, so its scope
 * cases strip a bag against a hand-built caller context instead.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { classifications, getRoute, type Models, type Token } from '@/security/core';
import { handler, type ModelBag } from '@/security/handler';
import { stripBag } from '@/security/stripper';
import { resolveAccess, type CallerContext } from '@/security/access-resolvers';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;

const CONTACTS = 'GET /api/household/emergency-contacts';
const VISITS = 'GET /api/household/visits';
const SEARCH = 'GET /api/people/search';
const ONBOARDING = 'GET /api/profile/onboarding-status';

const SELF = 5;
const HH = 7;
const OTHER_HH = 8;

type Flag = 'isFinance' | 'isBoardMember' | 'isInventoryManager' | 'isSysadmin' | 'isOperations' | 'isKeyholder' | 'isBackgroundCheckReviewer';
type Claims = Partial<Record<Flag, boolean>> & { householdId?: number; householdLead?: boolean };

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

async function admitsKiosk(endpoint: string): Promise<boolean> {
    const route = getRoute(endpoint);
    if (!route) throw new Error(`no registry entry for ${endpoint}`);
    return (await resolveAccess(route.authorize, { auth: { type: 'kiosk' }, params: {}, callerContext: ctx({ isKiosk: true }) })).allowed;
}

function tierOf(model: Models, field: string): unknown {
    return (classifications[model] as Record<string, unknown>)[field];
}

function authenticatedView(endpoint: string): readonly Token[] {
    const entry = getRoute(endpoint)?.orderedView.find(([role]) => role === 'authenticated');
    if (!entry) throw new Error(`no authenticated view on ${endpoint}`);
    return entry[1];
}

beforeEach(() => mockSession.mockReset());

describe(CONTACTS, () => {
    const contact = { id: 1, householdId: HH, name: 'Ana Rivera', phone: '555-0101', email: 'ana@x.test', relationship: 'Aunt', priority: 0, invalid: false };

    it.each([
        ['a household lead', { householdId: HH, householdLead: true }],
        ['a sysadmin in the household', { householdId: HH, isSysadmin: true }],
    ] as const)('lets %s read the household contacts in their current shape', async (_who, claims) => {
        const { res } = await call(CONTACTS, claims, { LeadEmergencyContact: [contact] });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ contacts: [contact] });
    });

    it.each([
        ['a household member who is not a lead', { householdId: HH, householdLead: false }],
        ['BOARD in the household, not a lead', { householdId: HH, isBoardMember: true }],
        ['a keyholder in the household, not a lead', { householdId: HH, isKeyholder: true }],
        ['a person with no household', {}],
    ] as const)('gives %s no contact', async (_who, claims) => {
        const { res } = await call(CONTACTS, claims, { LeadEmergencyContact: [contact] });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ contacts: [] });
    });

    it('keeps no detail of another household’s contact from a lead', async () => {
        const foreign = { ...contact, id: 2, householdId: OTHER_HH };
        const { res } = await call(CONTACTS, { householdId: HH, householdLead: true }, { LeadEmergencyContact: [contact, foreign] });
        expect(await res.json()).toEqual({ contacts: [contact, { id: 2, householdId: OTHER_HH, priority: 0 }] });
    });

    it('keeps no detail of a contact row without its household', async () => {
        const { householdId: _omitted, ...keyless } = contact;
        const { res } = await call(CONTACTS, { householdId: HH, householdLead: true }, { LeadEmergencyContact: [keyless] });
        expect(await res.json()).toEqual({ contacts: [{ id: 1, priority: 0 }] });
    });

    it('drops the conflict id and phone digits a contact does not declare', async () => {
        const { res } = await call(CONTACTS, { householdId: HH, householdLead: true }, {
            LeadEmergencyContact: [{ ...contact, conflictParticipantId: 21, phoneDigits: '5550101' }],
        });
        expect(await res.json()).toEqual({ contacts: [contact] });
    });

    it('401s a signed-out caller', async () => {
        const { res, impl } = await call(CONTACTS, null, { LeadEmergencyContact: [contact] });
        expect(res.status).toBe(401);
        expect(impl).not.toHaveBeenCalled();
    });

    it('refuses a kiosk', async () => {
        expect(await admitsKiosk(CONTACTS)).toBe(false);
    });

    it('keeps each mirrored field at its EmergencyContact tier', () => {
        for (const field of ['id', 'householdId', 'name', 'phone', 'email', 'relationship', 'priority']) {
            expect([field, tierOf('LeadEmergencyContact', field)]).toEqual([field, tierOf('EmergencyContact', field)]);
        }
        expect(tierOf('LeadEmergencyContact', 'invalid')).toBe(tierOf('EmergencyContact', 'conflictParticipantId'));
    });
});

describe(VISITS, () => {
    // Household 7 is people 5 (the caller), 6 and 9; person 40 lives elsewhere.
    const visit = (id: number, personId: number) => ({
        id,
        personId,
        arrivedAt: '2026-11-20T15:00:00.000Z',
        departedAt: '2026-11-20T17:00:00.000Z',
        arrivedVia: 'KIOSK',
        departedVia: 'KIOSK',
        arrivedLive: true,
        associatedEventId: null,
        person: { id: personId, name: `Person ${personId}` },
        event: null,
    });
    const timeless = (v: ReturnType<typeof visit>) => {
        const { arrivedAt: _a, departedAt: _d, ...rest } = v;
        return rest;
    };
    const lead = ctx({ selfId: SELF, householdId: HH, ledHouseholdMemberIds: new Set([5, 6, 9]) });
    const member = ctx({ selfId: SELF, householdId: HH });

    function visits(caller: CallerContext, rows: unknown[]): unknown {
        return stripBag({ Visit: rows }, authenticatedView(VISITS), caller).Visit;
    }

    it('admits any session and no kiosk', async () => {
        expect(getRoute(VISITS)?.authorize).toBe('authenticated');
        expect(await admitsKiosk(VISITS)).toBe(false);
    });

    it('401s a signed-out caller', async () => {
        const { res, impl } = await call(VISITS, null, { Visit: [] });
        expect(res.status).toBe(401);
        expect(impl).not.toHaveBeenCalled();
    });

    it('lets a lead read every household member’s visit in its current shape', () => {
        const rows = [visit(1, 5), visit(2, 9)];
        expect(visits(lead, rows)).toEqual(rows);
    });

    it('gives a member who is not a lead their own times and no sibling’s', () => {
        expect(visits(member, [visit(1, 5), visit(2, 9)])).toEqual([visit(1, 5), timeless(visit(2, 9))]);
    });

    it('keeps another household’s visit times from a lead', () => {
        expect(visits(lead, [visit(3, 40)])).toEqual([timeless(visit(3, 40))]);
    });

    it('drops the tombstone and force-close fields from everyone', () => {
        const row = { ...visit(1, 5), deletedAt: null, deletedById: null, forceCloseToken: 'tok', forceCloseActorId: 2, facilityCloseId: 3 };
        expect(visits(lead, [row])).toEqual([visit(1, 5)]);
    });
});

describe(SEARCH, () => {
    const householdMember = { id: 20, name: 'Lee Rivera', email: 'lee@x.test', isHouseholdLead: true };
    const flags = {
        isSysadmin: false,
        isBoardMember: true,
        isKeyholder: true,
        isBackgroundCheckReviewer: false,
        isOperations: false,
        isInventoryManager: false,
        isFinance: false,
        isKeyVolunteer: true,
    };
    const contactsView = {
        id: 20,
        name: 'Lee Rivera',
        nickname: 'Lee',
        email: 'lee@x.test',
        phone: '555-0199',
        isMember: true,
        ...flags,
        household: { id: HH, name: 'Rivera', householdMembers: [householdMember], orgMembership: { status: 'ACTIVE' } },
    };
    const person = {
        ...contactsView,
        dateOfBirth: '1980-01-01T00:00:00.000Z',
        isDeclaredAdult: false,
        lastBackgroundCheck: '2025-06-01T00:00:00.000Z',
        leaderIneligibility: null,
    };
    const page = { people: [person] };

    it.each([
        ['a sysadmin', { isSysadmin: true }],
        ['BOARD', { isBoardMember: true }],
    ] as const)('lets %s search in the current shape', async (_who, claims) => {
        const { res } = await call(SEARCH, claims, { PeopleSearchPage: page });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(page);
    });

    it('gives operations the contacts view with every role pill, and no age, check date or eligibility reason', async () => {
        const { res } = await call(SEARCH, { isOperations: true }, { PeopleSearchPage: page });
        expect(res.status).toBe(200);
        const [seen] = (await res.json()).people;
        expect(seen).toEqual(contactsView);
        expect(seen).toMatchObject(flags);
        for (const field of ['dateOfBirth', 'isDeclaredAdult', 'lastBackgroundCheck', 'leaderIneligibility']) {
            expect(seen).not.toHaveProperty(field);
        }
    });

    it('gives operations the badge year, and keeps the roster years list from them', async () => {
        const roster = { people: [{ id: 20, name: 'Lee Rivera', nickname: 'Lee', year: '2026-2027' }] };
        const ops = await call(SEARCH, { isOperations: true }, { PeopleSearchPage: roster });
        expect(await ops.res.json()).toEqual(roster);

        const years = { years: ['2026-2027'], current: '2026-2027' };
        const opsYears = await call(SEARCH, { isOperations: true }, { PeopleRosterYears: years });
        expect(await opsYears.res.json()).toEqual({ current: '2026-2027' });
        const boardYears = await call(SEARCH, { isBoardMember: true }, { PeopleRosterYears: years });
        expect(await boardYears.res.json()).toEqual(years);
    });

    it.each([
        ['a keyholder', { isKeyholder: true }],
        ['FINANCE', { isFinance: true }],
        ['an inventory manager', { isInventoryManager: true }],
        ['a background-check reviewer', { isBackgroundCheckReviewer: true }],
        ['a household lead', { householdId: HH, householdLead: true }],
        ['a person with no role', {}],
    ] as const)('403s %s without running the impl', async (_who, claims) => {
        const { res, impl } = await call(SEARCH, claims, { PeopleSearchPage: page });
        expect(res.status).toBe(403);
        expect(impl).not.toHaveBeenCalled();
    });

    it('401s a signed-out caller', async () => {
        const { res, impl } = await call(SEARCH, null, { PeopleSearchPage: page });
        expect(res.status).toBe(401);
        expect(impl).not.toHaveBeenCalled();
    });

    it('refuses a kiosk', async () => {
        expect(await admitsKiosk(SEARCH)).toBe(false);
    });

    it('drops a household member’s date of birth, Google id and the household address', async () => {
        const { res } = await call(SEARCH, { isBoardMember: true }, {
            PeopleSearchPage: {
                people: [{
                    ...person,
                    googleId: 'g-20',
                    household: {
                        ...person.household,
                        line1: '1 Elm St',
                        householdMembers: [{ ...householdMember, dateOfBirth: '2014-03-02', lastBackgroundCheck: '2025-01-01' }],
                    },
                }],
            },
        });
        expect(await res.json()).toEqual(page);
    });

    it('makes the derived role pills and badge year public, leaving their source columns as they are', () => {
        for (const field of [...Object.keys(flags), 'year']) {
            expect([field, tierOf('PeopleSearchPerson', field)]).toEqual([field, 'public']);
        }
        for (const field of ['isSysadmin', 'isKeyholder', 'isBackgroundCheckReviewer']) {
            expect([field, tierOf('Person', field)]).toEqual([field, 'internal']);
        }
        expect(tierOf('PersonRole', 'role')).toBe('internal');
        expect(tierOf('OrgMembershipProcess', 'status')).toBe('internal');
    });

    it('keeps each mirrored field at its source tier', () => {
        for (const field of ['id', 'name', 'nickname', 'email', 'phone', 'dateOfBirth', 'isDeclaredAdult', 'lastBackgroundCheck']) {
            expect([field, tierOf('PeopleSearchPerson', field)]).toEqual([field, tierOf('Person', field)]);
        }
        expect(tierOf('PeopleSearchPerson', 'isMember')).toBe(tierOf('OrgMembership', 'status'));
        expect(tierOf('PeopleSearchPerson', 'leaderIneligibility')).toBe(tierOf('Person', 'lastBackgroundCheck'));
        expect(tierOf('PeopleRosterYears', 'years')).toBe(tierOf('OrgMembershipProcess', 'status'));
        for (const field of ['id', 'name']) {
            expect([field, tierOf('PeopleSearchHousehold', field)]).toEqual([field, tierOf('Household', field)]);
        }
        for (const field of ['id', 'name', 'email', 'isHouseholdLead']) {
            expect([field, tierOf('PeopleSearchHouseholdMember', field)]).toEqual([field, tierOf('Person', field)]);
        }
    });
});

describe(ONBOARDING, () => {
    const status = {
        personId: SELF,
        phone: '555-0101',
        needsPhone: false,
        isLead: true,
        needsEmergencyContact: false,
        emergencyContactName: 'Ana Rivera',
        emergencyContactPhone: '555-0102',
    };

    it.each([
        ['a household lead', { householdId: HH, householdLead: true }],
        ['a household member who is not a lead', { householdId: HH, householdLead: false }],
        ['a person with no household', {}],
    ] as const)('lets %s read their own status in its current shape', async (_who, claims) => {
        const { res } = await call(ONBOARDING, claims, { OnboardingStatus: status });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(status);
    });

    it('keeps another person’s phone and contact from the caller', async () => {
        const { res } = await call(ONBOARDING, { householdId: HH }, { OnboardingStatus: { ...status, personId: 6 } });
        expect(await res.json()).toEqual({ personId: 6, isLead: true });
    });

    it('keeps nothing sensitive on a status without its person', async () => {
        const { personId: _omitted, ...keyless } = status;
        const { res } = await call(ONBOARDING, { householdId: HH }, { OnboardingStatus: keyless });
        expect(await res.json()).toEqual({ isLead: true });
    });

    it('401s a signed-out caller', async () => {
        const { res, impl } = await call(ONBOARDING, null, { OnboardingStatus: status });
        expect(res.status).toBe(401);
        expect(impl).not.toHaveBeenCalled();
    });

    it('refuses a kiosk', async () => {
        expect(await admitsKiosk(ONBOARDING)).toBe(false);
    });

    it('keeps each field at its source tier', () => {
        expect(tierOf('OnboardingStatus', 'personId')).toBe(tierOf('Person', 'id'));
        expect(tierOf('OnboardingStatus', 'phone')).toBe(tierOf('Person', 'phone'));
        expect(tierOf('OnboardingStatus', 'needsPhone')).toBe(tierOf('Person', 'dateOfBirth'));
        expect(tierOf('OnboardingStatus', 'isLead')).toBe(tierOf('Person', 'isHouseholdLead'));
        expect(tierOf('OnboardingStatus', 'needsEmergencyContact')).toBe(tierOf('EmergencyContact', 'name'));
        expect(tierOf('OnboardingStatus', 'emergencyContactName')).toBe(tierOf('EmergencyContact', 'name'));
        expect(tierOf('OnboardingStatus', 'emergencyContactPhone')).toBe(tierOf('EmergencyContact', 'phone'));
    });
});
