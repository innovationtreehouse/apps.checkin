/**
 * @jest-environment node
 */
/**
 * Admission and view for the board's compliance dashboard, the household ops
 * list and detail, and the person-merge preview (registry.ts). Each case sends
 * a request through handler() with the real authenticateRequest; only
 * next-auth's getServerSession is stubbed (jest.setup.js mocks it). A refused
 * caller never reaches the impl.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { classifications, getRoute, type Models } from '@/security/core';
import { handler, type ModelBag } from '@/security/handler';
import { resolveAccess, type CallerContext } from '@/security/access-resolvers';

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;

const COMPLIANCE = 'GET /api/membership-audit/compliance';
const HOUSEHOLDS = 'GET /api/membership-ops/households';
const ANALYZE = 'GET /api/membership-ops/people/merge/analyze';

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

async function call(endpoint: string, claims: Claims | null, bag: ModelBag, query = '') {
    signIn(claims);
    const impl = jest.fn(async () => bag);
    const req = new NextRequest(`http://localhost${endpoint.slice('GET '.length)}${query}`);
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

function expectMirrored(model: Models, source: Models, fields: readonly string[]) {
    for (const field of fields) {
        expect([model, field, tierOf(model, field)]).toEqual([model, field, tierOf(source, field)]);
    }
}

beforeEach(() => mockSession.mockReset());

const compliancePerson = { personId: 21, name: 'Sam Rivera', householdId: 7, programId: 3, programName: 'Robotics', reason: 'PERSON_BG_NEEDED' };
const compliance = {
    households: [{
        id: 7,
        name: 'Rivera',
        reasons: ['STALE_BG'],
        lastBackgroundCheck: '2023-05-01T00:00:00.000Z',
        leads: [{ id: 20, name: 'Lee Rivera', phone: '555-0199', email: 'lee@x.test' }],
    }],
    peopleNeedingBgCheck: [compliancePerson],
    peopleMissingDob: [{ ...compliancePerson, reason: 'DOB_MISSING' }],
    peopleWithDisputedCheck: [{ ...compliancePerson, programId: null, programName: null, reason: 'BG_DISPUTED' }],
    positionHolders: [{
        personId: 20,
        name: 'Lee Rivera',
        householdId: 7,
        positions: [{ kind: 'BUCKET_OWNER', label: 'Bucket owner: Robotics', year: 2026 }],
        year: 2026,
        lastBackgroundCheck: null,
        standing: 'NO_CHECK',
    }],
    upcomingLapses: {
        policySet: true,
        boundary: '2027-09-01T00:00:00.000Z',
        people: [{ personId: 21, name: 'Sam Rivera', householdId: 7, lastBackgroundCheck: '2024-08-15T00:00:00.000Z', lapsesOn: '2026-08-15T00:00:00.000Z' }],
    },
    blanketStamped: [{
        processId: 40,
        householdId: 7,
        householdName: 'Rivera',
        bgClearedAt: '2025-02-01T15:00:00.000Z',
        consentRecorded: true,
        leads: [{ personId: 20, name: 'Lee Rivera', email: 'lee@x.test', likelySubject: true }],
    }],
    mergeInheritedBgChecks: [{ personId: 20, name: 'Lee Rivera', householdId: 7, lastBackgroundCheck: '2025-02-01T00:00:00.000Z', fromName: 'L. Rivera' }],
    peopleAwaitingAgreement: [{ ...compliancePerson, programId: null, programName: null, reason: 'AGREEMENT_OUTSTANDING' }],
    peopleFreeTimeWithoutAgreement: [{ ...compliancePerson, programId: null, programName: null, reason: 'FREE_TIME_WITHOUT_AGREEMENT', lastVisitAt: '2026-11-20T18:00:00.000Z' }],
};

const listMember = { id: 20, name: 'Lee Rivera', email: 'lee@x.test', isBoardMember: false, emailUndeliverableAt: null, isHouseholdLead: true, lastBackgroundCheck: '2025-02-01T00:00:00.000Z' };
const householdList = {
    households: [{
        id: 7,
        name: 'Rivera',
        householdMembers: [listMember],
        orgMembership: { status: 'ACTIVE', memberSince: '2024-09-01T00:00:00.000Z' },
        awaitingPayment: false,
        applicationStep: null,
        settledForComingYear: true,
        reactivatesYear: 2026,
        bgValidUntil: '2027-09-01T00:00:00.000Z',
        notRenewing: null,
        validUntil: '2027-09-01T00:00:00.000Z',
        lastRevoke: { at: '2026-12-20T18:00:00.000Z', by: 'Pat Board', reason: 'payment lapsed' },
    }],
    grantYears: [{ year: 2026, label: '2026-2027' }],
    renewalProductMissing: null,
};
const householdDetail = {
    signing: { processId: 40, contractStarted: true, contractSignedAt: '2026-09-02T00:00:00.000Z', signerName: 'Lee Rivera' },
    household: {
        id: 7,
        name: 'Rivera',
        archivedAt: null,
        line1: '1 Elm St',
        line2: null,
        city: 'Springfield',
        state: 'IL',
        postalCode: '62701',
        householdMembers: [{
            id: 20,
            name: 'Lee Rivera',
            email: 'lee@x.test',
            isHouseholdLead: true,
            lastBackgroundCheck: '2025-02-01T00:00:00.000Z',
            dateOfBirth: '1980-01-01',
            isDeclaredAdult: false,
            ageToCome: null,
            programParticipants: [{ status: 'ENROLLED', program: { id: 3, name: 'Robotics' } }],
            bgValidUntil: '2027-09-01T00:00:00.000Z',
            disputed: false,
        }],
        orgMembership: { id: 11, status: 'ACTIVE', memberSince: '2024-09-01T00:00:00.000Z', isVolunteerFamily: false },
        emergencyContactName: 'Ana Rivera',
        emergencyContactPhone: '555-0101',
        emergencyContactEmail: 'ana@x.test',
        householdLeads: [{ personId: 20 }],
        bgValidUntil: '2027-09-01T00:00:00.000Z',
    },
    validUntil: '2027-09-01T00:00:00.000Z',
};

const subject = (id: number) => ({
    id,
    name: 'Lee Rivera',
    email: `lee${id}@x.test`,
    phone: '555-0199',
    googleId: `g-${id}`,
    emailVerified: null,
    dateOfBirth: '1980-01-01',
    household: {
        id: 7,
        name: 'Rivera',
        orgMembership: { status: 'ACTIVE' },
        householdMembers: [{ id, name: 'Lee Rivera', isHouseholdLead: true }],
    },
    _count: { rawBadgeLogs: 2, visits: 3, programParticipants: 1, programVolunteers: 0 },
});
const analysis = {
    participants: [subject(20), subject(22)],
    membershipBlock: { aAsKeeper: null, bAsKeeper: 'Cannot merge: …' },
    bgNotice: { aAsKeeper: { date: '2025-02-01T00:00:00.000Z' }, bAsKeeper: null },
    collisions: [
        { type: 'openVisit', message: 'Both have an open building visit. Close one visit first.' },
        { type: 'bgAttestation', message: 'Both attested the same background check (1 shared review).', attestationIds: [9] },
    ],
};

describe.each([
    [COMPLIANCE, { CompliancePage: compliance }, compliance, ''],
    [HOUSEHOLDS, { OpsHouseholdsPage: householdList }, householdList, ''],
    [HOUSEHOLDS, { OpsHouseholdsPage: householdDetail }, householdDetail, '?id=7'],
    [ANALYZE, { MergeAnalysis: analysis }, analysis, '?a=20&b=22'],
] as const)('%s%s', (endpoint, bag, wire, query) => {
    it.each([
        ['a sysadmin', { isSysadmin: true }],
        ['BOARD', { isBoardMember: true }],
    ] as const)('lets %s read it in its current shape', async (_who, claims) => {
        const { res } = await call(endpoint, claims, bag, query);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(wire);
    });

    it.each([
        ['a keyholder', { isKeyholder: true }],
        ['an operations volunteer', { isOperations: true }],
        ['FINANCE', { isFinance: true }],
        ['a background-check reviewer', { isBackgroundCheckReviewer: true }],
        ['an inventory manager', { isInventoryManager: true }],
        ['a household lead', { householdId: 7, householdLead: true }],
        ['a person with no role', {}],
    ] as const)('403s %s without running the impl', async (_who, claims) => {
        const { res, impl } = await call(endpoint, claims, bag, query);
        expect(res.status).toBe(403);
        expect(impl).not.toHaveBeenCalled();
    });

    it('401s a signed-out caller', async () => {
        const { res, impl } = await call(endpoint, null, bag, query);
        expect(res.status).toBe(401);
        expect(impl).not.toHaveBeenCalled();
    });

    it('refuses a kiosk', async () => {
        expect(await admitsKiosk(endpoint)).toBe(false);
    });
});

describe('undeclared fields', () => {
    it('drop from the compliance lists', async () => {
        const { res } = await call(COMPLIANCE, { isBoardMember: true }, {
            CompliancePage: {
                ...compliance,
                households: [{ ...compliance.households[0], line1: '1 Elm St', leads: [{ ...compliance.households[0].leads[0], dateOfBirth: '1980-01-01' }] }],
                peopleNeedingBgCheck: [{ ...compliancePerson, dateOfBirth: '2008-01-01', lastBackgroundCheck: '2020-01-01' }],
                mergeInheritedBgChecks: [{ ...compliance.mergeInheritedBgChecks[0], snapshot: { allergies: 'nuts' } }],
                upcomingLapses: {
                    ...compliance.upcomingLapses,
                    recheckMonths: 24,
                    people: [{ ...compliance.upcomingLapses.people[0], dateOfBirth: '1990-01-01', isDeclaredAdult: true }],
                },
            },
        });
        expect(await res.json()).toEqual(compliance);
    });

    it('drop from the household list and detail', async () => {
        const list = await call(HOUSEHOLDS, { isBoardMember: true }, {
            OpsHouseholdsPage: {
                ...householdList,
                households: [{
                    ...householdList.households[0],
                    householdMembers: [{ ...listMember, googleId: 'g-20', allergies: 'nuts' }],
                    orgMembership: { ...householdList.households[0].orgMembership, notRenewingYear: 2027, processes: [{ id: 40 }] },
                }],
            },
        });
        expect(await list.res.json()).toEqual(householdList);

        const detail = await call(HOUSEHOLDS, { isBoardMember: true }, {
            OpsHouseholdsPage: {
                ...householdDetail,
                signing: { ...householdDetail.signing, zohoEnvelopeId: 'env-1' },
                household: { ...householdDetail.household, emergencyContacts: [{ name: 'Ana Rivera', phone: '555-0101' }] },
            },
        }, '?id=7');
        expect(await detail.res.json()).toEqual(householdDetail);
    });

    it('drop from the merge preview, keeping the relation counts', async () => {
        const { res } = await call(ANALYZE, { isSysadmin: true }, {
            MergeAnalysis: {
                ...analysis,
                participants: [{ ...subject(20), lastBackgroundCheck: '2025-02-01', allergies: 'nuts', household: { ...subject(20).household, line1: '1 Elm St' } }, subject(22)],
            },
        }, '?a=20&b=22');
        expect(await res.json()).toEqual(analysis);
    });
});

describe('the compliance upcoming-lapses answer', () => {
    it.each([
        ['a sysadmin', { isSysadmin: true }],
        ['BOARD', { isBoardMember: true }],
    ] as const)('keeps every field of the listed answer for %s', async (_who, claims) => {
        const { res } = await call(COMPLIANCE, claims, { CompliancePage: compliance });
        const body = await res.json();
        expect(body.upcomingLapses).toEqual(compliance.upcomingLapses);
        expect(Object.keys(body.upcomingLapses.people[0]).sort()).toEqual(['householdId', 'lapsesOn', 'lastBackgroundCheck', 'name', 'personId']);
    });

    it('keeps the unset-policy answer', async () => {
        const unset = { ...compliance, upcomingLapses: { policySet: false } };
        const { res } = await call(COMPLIANCE, { isBoardMember: true }, { CompliancePage: unset });
        expect((await res.json()).upcomingLapses).toEqual({ policySet: false });
    });
});

describe('mirrored fields keep their schema tiers', () => {
    it('on the compliance models', () => {
        expectMirrored('ComplianceHousehold', 'Household', ['id', 'name']);
        expectMirrored('ComplianceLead', 'Person', ['id', 'name', 'phone', 'email']);
        expect(tierOf('ComplianceHousehold', 'lastBackgroundCheck')).toBe(tierOf('Person', 'lastBackgroundCheck'));
        expect(tierOf('ComplianceHousehold', 'reasons')).toBe(tierOf('OrgMembershipProcess', 'status'));
        expect(tierOf('CompliancePerson', 'personId')).toBe(tierOf('Person', 'id'));
        expect(tierOf('CompliancePerson', 'name')).toBe(tierOf('Person', 'name'));
        expect(tierOf('CompliancePerson', 'householdId')).toBe(tierOf('Person', 'householdId'));
        expect(tierOf('CompliancePerson', 'programName')).toBe(tierOf('Program', 'name'));
        expect(tierOf('CompliancePerson', 'reason')).toBe(tierOf('Person', 'dateOfBirth'));
        expect(tierOf('CompliancePerson', 'lastVisitAt')).toBe(tierOf('Visit', 'arrivedAt'));
        expect(tierOf('CompliancePerson', 'agreementYear')).toBe(tierOf('OrgMembershipProcess', 'appliesToYear'));
        expect(tierOf('CompliancePositionHolder', 'positions')).toBe(tierOf('BudgetOwner', 'name'));
        expect(tierOf('CompliancePositionHolder', 'year')).toBe(tierOf('Program', 'appliesToYear'));
        expect(tierOf('CompliancePositionHolder', 'lastBackgroundCheck')).toBe(tierOf('Person', 'lastBackgroundCheck'));
        expect(tierOf('CompliancePositionHolder', 'standing')).toBe(tierOf('Person', 'dateOfBirth'));
        expectMirrored('ComplianceUpcomingLapse', 'CompliancePerson', ['personId', 'name', 'householdId']);
        expect(tierOf('ComplianceUpcomingLapse', 'lastBackgroundCheck')).toBe(tierOf('Person', 'lastBackgroundCheck'));
        expect(tierOf('ComplianceUpcomingLapse', 'lapsesOn')).toBe(tierOf('Person', 'lastBackgroundCheck'));
        expect(tierOf('ComplianceUpcomingLapses', 'policySet')).toBe(tierOf('BoardSettings', 'bgRecheckMonths'));
        expect(tierOf('ComplianceUpcomingLapses', 'boundary')).toBe(tierOf('BoardSettings', 'orgMembershipYearBoundary'));
        expect(tierOf('ComplianceBlanketStamp', 'bgClearedAt')).toBe(tierOf('OrgMembershipProcess', 'bgClearedAt'));
        expect(tierOf('ComplianceStampedLead', 'name')).toBe(tierOf('Person', 'email'));
        expect(tierOf('ComplianceStampedLead', 'email')).toBe(tierOf('Person', 'email'));
        expect(tierOf('ComplianceMergeInherited', 'name')).toBe(tierOf('Person', 'email'));
        expect(tierOf('ComplianceMergeInherited', 'fromName')).toBe(tierOf('PersonMerge', 'snapshot'));
    });

    it('on the household ops models', () => {
        expectMirrored('OpsHousehold', 'Household', ['id', 'name', 'archivedAt', 'line1', 'line2', 'city', 'state', 'postalCode']);
        expectMirrored('OpsHouseholdMember', 'Person', ['id', 'name', 'email', 'isBoardMember', 'emailUndeliverableAt', 'isHouseholdLead', 'lastBackgroundCheck', 'dateOfBirth', 'isDeclaredAdult']);
        expect(tierOf('OpsHouseholdMember', 'ageToCome')).toBe(tierOf('Person', 'dateOfBirth'));
        expectMirrored('OpsHouseholdMembership', 'OrgMembership', ['id', 'status', 'memberSince', 'isVolunteerFamily']);
        expectMirrored('OpsMemberEnrollment', 'ProgramParticipant', ['status']);
        expectMirrored('OpsEnrollmentProgram', 'Program', ['id', 'name']);
        expect(tierOf('OpsHousehold', 'emergencyContactName')).toBe(tierOf('EmergencyContact', 'name'));
        expect(tierOf('OpsHousehold', 'emergencyContactPhone')).toBe(tierOf('EmergencyContact', 'phone'));
        expect(tierOf('OpsHousehold', 'emergencyContactEmail')).toBe(tierOf('EmergencyContact', 'email'));
        expect(tierOf('OpsHousehold', 'notRenewing')).toBe(tierOf('OrgMembership', 'notRenewingYear'));
        expect(tierOf('OpsHousehold', 'awaitingPayment')).toBe(tierOf('OrgMembershipProcess', 'status'));
        expect(tierOf('OpsHousehold', 'awaitingPaymentYear')).toBe(tierOf('OrgMembershipProcess', 'appliesToYear'));
        expect(tierOf('OpsHousehold', 'reactivatesYear')).toBe(tierOf('OrgMembershipProcess', 'status'));
        expect(tierOf('OpsHousehold', 'reactivatesYear')).toBe(tierOf('Person', 'lastBackgroundCheck'));
        expect(tierOf('OpsHousehold', 'validUntil')).toBe(tierOf('OrgMembership', 'status'));
        expect(tierOf('OpsHousehold', 'lastRevoke')).toBe(tierOf('AuditLog', 'newData'));
        expect(tierOf('OpsHouseholdsPage', 'renewalProductMissing')).toBe(tierOf('MembershipYearVariant', 'shopifyVariantId'));
        expect(tierOf('OpsHouseholdsPage', 'grantYears')).toBe(tierOf('BoardSettings', 'orgMembershipYearBoundary'));
        expect(tierOf('OpsHouseholdSigning', 'processId')).toBe(tierOf('OrgMembershipProcess', 'id'));
        expect(tierOf('OpsHouseholdSigning', 'contractStarted')).toBe(tierOf('OrgMembershipProcess', 'zohoEnvelopeId'));
        expect(tierOf('OpsHouseholdSigning', 'contractSignedAt')).toBe(tierOf('OrgMembershipProcess', 'contractSignedAt'));
        expect(tierOf('OpsHouseholdSigning', 'signerName')).toBe(tierOf('Person', 'email'));
    });

    it('on the merge preview models', () => {
        expectMirrored('MergeSubject', 'Person', ['id', 'name', 'email', 'phone', 'googleId', 'emailVerified', 'dateOfBirth']);
        expectMirrored('MergeSubjectHousehold', 'Household', ['id', 'name']);
        expectMirrored('MergeSubjectMembership', 'OrgMembership', ['status']);
        expectMirrored('MergeSubjectHouseholdMember', 'Person', ['id', 'name', 'isHouseholdLead']);
        expect(tierOf('MergeAnalysis', 'membershipBlock')).toBe(tierOf('OrgMembership', 'status'));
        expect(tierOf('MergeAnalysis', 'bgNotice')).toBe(tierOf('Person', 'lastBackgroundCheck'));
        expect(tierOf('MergeCollision', 'type')).toBe(tierOf('Visit', 'departedAt'));
        expect(tierOf('MergeCollision', 'attestationIds')).toBe(tierOf('BackgroundCheckAttestation', 'id'));
    });
});
