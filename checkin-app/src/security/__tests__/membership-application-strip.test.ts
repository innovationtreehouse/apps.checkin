/**
 * @jest-environment node
 */
/**
 * Boundary coverage for B28, a family telling the Board it won't renew.
 * The Board's application rows carry `notRenewing`, `boardRecordedSignature` and
 * the yes-or-no facts from the row's audit history at the internal tier, and mirror
 * OrgMembershipProcess's tiers for every other field; POST and DELETE /api/membership/not-renewing return the caller's own
 * household's OrgMembership under GET /api/household's view.
 */
import '@/security/registry';
import { getRoute, type Token } from '@/security/core';
import { stripValue } from '@/security/stripper';
import type { CallerContext } from '@/security/access-resolvers';
import { classifications } from '@/security/membershipApplicationSyntheticClassifications';
import { classifications as schema } from '@/security/generated/classifications';

function ctx(opts: Partial<CallerContext> = {}): CallerContext {
    return {
        selfId: 1,
        householdId: 10,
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

function spec(endpoint: string) {
    const route = getRoute(endpoint);
    if (!route) throw new Error(`no registry entry for ${endpoint}`);
    return route;
}

function tokensFor(endpoint: string, role: string): readonly Token[] {
    const entry = spec(endpoint).orderedView.find(([r]) => r === role);
    if (!entry) throw new Error(`${endpoint} has no view for ${role}`);
    return entry[1];
}

const APPLICATIONS = 'GET /api/membership-ops/applications';
const NOT_RENEWING = ['POST /api/membership/not-renewing', 'DELETE /api/membership/not-renewing'];

const AUDIT_FACTS = ['closedAsWrongPerson', 'blockedByCheckReview', 'holdsRejection'] as const;

const applicationRow = {
    id: 3,
    kind: 'RENEWAL',
    status: 'PENDING_RENEWAL',
    createdAt: '2026-08-01T00:00:00.000Z',
    zohoEnvelopeId: 'env-1',
    contractSignedAt: null,
    bgConsentAt: null,
    bgClearedAt: null,
    paidAt: null,
    requestedForHouseholdId: null,
    membershipYear: 2026,
    notRenewing: true,
    boardRecordedSignature: true,
    signatureSource: 'BOARD_RECORDED',
    closedAsWrongPerson: true,
    blockedByCheckReview: true,
    holdsRejection: true,
    archivedReason: 'WRONG_PERSON',
    isPaymentPlanRequested: true,
    shopifyInvoiceUrl: 'https://shop.example/invoice',
    attestations: [],
    subjectPerson: null,
    orgMembership: { householdId: 10, isVolunteerFamily: false },
};

describe('MembershipApplicationRow', () => {
    it('mirrors each OrgMembershipProcess field at its schema tier', () => {
        const { notRenewing, boardRecordedSignature, closedAsWrongPerson, blockedByCheckReview, holdsRejection, ...mirrored } = classifications.MembershipApplicationRow;
        for (const [field, tier] of Object.entries(mirrored)) {
            expect([field, tier]).toEqual([field, schema.OrgMembershipProcess[field as keyof typeof schema.OrgMembershipProcess]]);
        }
        expect(notRenewing).toBe('internal');
        expect(boardRecordedSignature).toBe(schema.OrgMembershipProcess.signatureSource);
        for (const tier of [closedAsWrongPerson, blockedByCheckReview, holdsRejection]) {
            expect(tier).toBe(schema.AuditLog.oldData);
            expect(tier).toBe(schema.AuditLog.newData);
        }
    });

    it.each(['isSysadmin', 'isBoardMember'])('reaches a %s with each fact from the audit history, and not the stored close reason', (role) => {
        const out = stripValue('MembershipApplicationRow', applicationRow, tokensFor(APPLICATIONS, role), ctx()) as Record<string, unknown>;
        for (const fact of AUDIT_FACTS) expect(out).toHaveProperty(fact, true);
        expect(out).not.toHaveProperty('archivedReason');
    });

    it('a public-only view keeps no fact from the audit history', () => {
        const out = stripValue('MembershipApplicationRow', applicationRow, ['public'], ctx()) as Record<string, unknown>;
        for (const fact of AUDIT_FACTS) expect(out).not.toHaveProperty(fact);
    });

    it.each(['isSysadmin', 'isBoardMember'])('reaches a %s with notRenewing, boardRecordedSignature and no field the row does not declare', (role) => {
        const out = stripValue('MembershipApplicationRow', applicationRow, tokensFor(APPLICATIONS, role), ctx()) as Record<string, unknown>;
        expect(out.notRenewing).toBe(true);
        expect(out.boardRecordedSignature).toBe(true);
        expect(out).not.toHaveProperty('signatureSource');
        expect(out.membershipYear).toBe(2026);
        expect(out.status).toBe('PENDING_RENEWAL');
        expect(out.orgMembership).toEqual({ householdId: 10, isVolunteerFamily: false });
        expect(out).not.toHaveProperty('isPaymentPlanRequested');
        expect(out).not.toHaveProperty('shopifyInvoiceUrl');
    });

    it.each(['isSysadmin', 'isBoardMember'])("keeps a person-level review's requested household for a %s, stripped as Household", (role) => {
        const personReview = {
            ...applicationRow,
            kind: 'PERSON_BG',
            requestedForHouseholdId: 10,
            orgMembership: null,
            requestedForHousehold: {
                name: 'Rivera',
                line1: '1 Main St',
                householdMembers: [{ id: 7, name: 'Ana Rivera', email: 'ana@example.com', isHouseholdLead: true }],
            },
        };
        const out = stripValue('MembershipApplicationRow', personReview, tokensFor(APPLICATIONS, role), ctx()) as Record<string, unknown>;
        expect(out.requestedForHousehold).toEqual({
            name: 'Rivera',
            line1: '1 Main St',
            householdMembers: [{ id: 7, name: 'Ana Rivera', email: 'ana@example.com', isHouseholdLead: true }],
        });
        const publicOnly = stripValue('MembershipApplicationRow', personReview, ['public'], ctx()) as Record<string, unknown>;
        expect(publicOnly.requestedForHousehold).toEqual({
            name: 'Rivera',
            householdMembers: [{ id: 7, name: 'Ana Rivera', isHouseholdLead: true }],
        });
    });

    it('a public-only view keeps no notRenewing or boardRecordedSignature', () => {
        const out = stripValue('MembershipApplicationRow', applicationRow, ['public'], ctx()) as Record<string, unknown>;
        expect(out).not.toHaveProperty('notRenewing');
        expect(out).not.toHaveProperty('boardRecordedSignature');
        expect(out.kind).toBe('RENEWAL');
    });

    it('is what the applications route declares it returns', () => {
        expect(spec(APPLICATIONS).returns).toContain('MembershipApplicationRow');
        expect(spec(APPLICATIONS).envelope).toBe('processes');
    });
});

describe('GET /api/membership-ops/membership-products', () => {
    const PRODUCTS = 'GET /api/membership-ops/membership-products';
    const problem = { year: 2026, cause: 'retired', message: 'The 2026-2027 membership product is archived in Shopify.', householdId: 10 };

    it('admits only the Board and sysadmins, under the problems envelope', () => {
        expect(spec(PRODUCTS).authorize).toEqual({ anyRole: ['isSysadmin', 'isBoardMember'] });
        expect(spec(PRODUCTS).envelope).toBe('problems');
        expect(spec(PRODUCTS).returns).toEqual(['MembershipProductProblem']);
    });

    it.each(['isSysadmin', 'isBoardMember'])('reaches a %s with the year, cause and message and nothing else', (role) => {
        const out = stripValue('MembershipProductProblem', problem, tokensFor(PRODUCTS, role), ctx()) as Record<string, unknown>;
        expect(out).toEqual({ year: 2026, cause: 'retired', message: problem.message });
    });
});

describe.each(NOT_RENEWING)('%s', (endpoint) => {
    it("admits any session and shows the household's membership under GET /api/household's view, minus the peer status scopes", () => {
        const route = spec(endpoint);
        expect(route.authorize).toBe('authenticated');
        expect(route.envelope).toBeNull();
        expect(route.returns).toEqual(['OrgMembership']);
        const peerStatusScopes = new Set(['their_own:internal', 'led_households:internal']);
        const householdView = spec('GET /api/household').orderedView.map(
            ([role, tokens]) => [role, tokens.filter((t) => !peerStatusScopes.has(t))],
        );
        expect(route.orderedView).toEqual(householdView);
    });
});
