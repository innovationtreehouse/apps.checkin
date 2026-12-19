/**
 * @jest-environment node
 */
// A scholarship or payment-plan request is the Board's and finance's alone; no
// other staff role sees one by default. The
// `hardship` tier carries those fields, and only Board and finance views hold a
// hardship token. View tokens and tiers come from the live registry and
// classifications, so these pins track policy edits.
import { stripValue } from '@/security/stripper';
import { scopesHeld, type CallerContext } from '@/security/access-resolvers';
import { rowRecords } from '@/security/financeView';
import {
    allFileRoutes,
    allRoutes,
    classifications,
    getRoute,
    parseToken,
    type Role,
    type Token,
} from '@/security/core';
import '@/security/registry';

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

function tokensFor(endpoint: string, role: Role): readonly Token[] {
    const spec = getRoute(endpoint);
    if (!spec) throw new Error(`no registry entry for ${endpoint}`);
    const entry = spec.orderedView.find(([r]) => r === role);
    if (!entry) throw new Error(`no orderedView entry for ${role} on ${endpoint}`);
    return entry[1];
}

const HARDSHIP_FIELDS = {
    OrgMembershipProcess: ['isPaymentPlanRequested', 'scholarshipRequestKind', 'paymentPlanYear'],
    ProgramParticipant: [
        'isPaymentPlanRequested',
        'scholarshipRequestKind',
        'wasOrgMemberAtApproval',
        'inventoryHeldAt',
        'paymentPlanDeniedAt',
        'feeHelpRequest',
        'seatTakenWithoutSaleAt',
        'enrollmentBasis',
    ],
    ProgramPaymentPlanDecision: ['outcome', 'decidedAt'],
    MembershipPaymentPlanDecision: ['outcome', 'decidedAt'],
    PaymentPlanRequest: ['processId', 'kind', 'year', 'requestedById', 'requestedAt', 'outcome', 'decidedById', 'decidedAt', 'reason', 'state'],
    MembershipPayment: ['planRequestId'],
} as const;

// The Board and finance are the only staff audiences.
const HARDSHIP_ROLES: ReadonlySet<Role> = new Set<Role>(['isBoardMember', 'isFinance']);
// A family reading its own rows is not staff.
const OWN_SCOPES: ReadonlySet<string> = new Set(['their_own', 'led_households']);
// A household lead reading their own household's rows is not staff either.
const isLeadOwnHousehold = (role: Role, token: Token) => role === 'householdLead' && token.startsWith('their_households:');

const PROGRAM_PAGE = 'GET /api/programs/[id]';
const PAYMENT_PLANS = 'GET /api/finance-ops/payment-plans';
const MEMBERSHIP_PAYMENT_PLANS = 'GET /api/finance-ops/membership-payment-plans';
const MY_PROGRAMS = 'GET /api/programs/mine';
const HOUSEHOLD_INTAKE = 'GET /api/household/intake';
const MEMBERSHIP_PAGE = 'GET /api/membership';

const participantRow = {
    programId: 7,
    personId: 501,
    status: 'PENDING',
    pendingSince: '2026-01-06T00:00:00.000Z',
    isPaymentPlanRequested: true,
    scholarshipRequestKind: 'SCHOLARSHIP',
    wasOrgMemberAtApproval: true,
    inventoryHeldAt: '2026-01-06T00:00:00.000Z',
    paymentPlanDeniedAt: '2026-01-08T00:00:00.000Z',
    feeHelpRequest: 'OPEN',
    seatTakenWithoutSaleAt: '2026-01-09T00:00:00.000Z',
    enrollmentBasis: 'OUTSIDE_PAYMENT',
    shopifyOrderId: '1001',
};

const processRow = {
    id: 12,
    kind: 'HOUSEHOLD',
    status: 'PENDING_PAYMENT',
    bgClearedAt: '2026-01-05T00:00:00.000Z',
    paidAt: null,
    isPaymentPlanRequested: true,
    scholarshipRequestKind: 'PAYMENT_PLAN',
    paymentPlanYear: 2026,
};

describe('hardship tier: which fields carry it', () => {
    it('is exactly the request, hold, approval and refusal fields', () => {
        const tiered: Record<string, string[]> = {};
        for (const [model, fields] of Object.entries(classifications as Record<string, Record<string, string>>)) {
            const hits = Object.entries(fields).filter(([, tier]) => tier === 'hardship').map(([f]) => f);
            if (hits.length) tiered[model] = hits.sort();
        }
        expect(tiered).toEqual({
            OrgMembershipProcess: [...HARDSHIP_FIELDS.OrgMembershipProcess].sort(),
            ProgramParticipant: [...HARDSHIP_FIELDS.ProgramParticipant].sort(),
            ProgramPaymentPlanDecision: [...HARDSHIP_FIELDS.ProgramPaymentPlanDecision].sort(),
            MembershipPaymentPlanDecision: [...HARDSHIP_FIELDS.MembershipPaymentPlanDecision].sort(),
            PaymentPlanRequest: [...HARDSHIP_FIELDS.PaymentPlanRequest].sort(),
            MembershipPayment: [...HARDSHIP_FIELDS.MembershipPayment].sort(),
            MyProgramEnrollment: ['isPaymentPlanRequested'],
            IntakeProcess: ['isPaymentPlanRequested'],
        });
    });

    it('is a valid token tier', () => {
        expect(parseToken('everyones:hardship')).toEqual({ scope: 'everyones', tier: 'hardship' });
        expect(parseToken('their_own:hardship')).toEqual({ scope: 'their_own', tier: 'hardship' });
    });
});

describe('hardship tier: no staff view but the Board and finance holds it', () => {
    const views: Array<[string, Role, readonly Token[]]> = [];
    for (const [endpoint, spec] of allRoutes()) {
        for (const [role, tokens] of spec.orderedView) views.push([endpoint, role, tokens]);
    }
    for (const [endpoint, spec] of allFileRoutes()) {
        for (const [role, tokens] of spec.orderedView) views.push([endpoint, role, tokens]);
    }

    it('every hardship grant is a Board or finance view, or a family reading its own rows', () => {
        const offenders = views.flatMap(([endpoint, role, tokens]) =>
            tokens
                .filter((t) => t.endsWith(':hardship'))
                .filter((t) => !HARDSHIP_ROLES.has(role) && !OWN_SCOPES.has(t.split(':')[0]) && !isLeadOwnHousehold(role, t))
                .map((t) => `${endpoint} ${role} ${t}`),
        );
        expect(offenders).toEqual([]);
    });

    it("the finance queues, the family's own enrollments and the lead's own application are the routes that grant it", () => {
        const granting = new Set(
            views.filter(([, , tokens]) => tokens.some((t) => t.endsWith(':hardship'))).map(([endpoint]) => endpoint),
        );
        expect([...granting].sort()).toEqual([
            MEMBERSHIP_PAYMENT_PLANS,
            `${MEMBERSHIP_PAYMENT_PLANS}/past`,
            PAYMENT_PLANS,
            `${PAYMENT_PLANS}/past`,
            MY_PROGRAMS,
            HOUSEHOLD_INTAKE,
            MEMBERSHIP_PAGE,
        ].sort());
    });
});

describe('hardship tier: staff audiences outside the Board and finance lose the request', () => {
    // Every registered route that returns ProgramParticipant or
    // OrgMembershipProcess to a staff role, except the event page.
    const staffViews: Array<[string, Role, 'ProgramParticipant' | 'OrgMembershipProcess', CallerContext]> = [
        [PROGRAM_PAGE, 'isSysadmin', 'ProgramParticipant', ctx()],
        [PROGRAM_PAGE, 'programLeadMentor', 'ProgramParticipant', ctx({ programsLed: new Set([7]) })],
        [PROGRAM_PAGE, 'programCoreVolunteer', 'ProgramParticipant', ctx({ programsCoreVolIn: new Set([7]) })],
        ['GET /api/membership-audit/turning-18', 'isSysadmin', 'ProgramParticipant', ctx()],
        ['GET /api/membership-ops/applications', 'isSysadmin', 'OrgMembershipProcess', ctx()],
        ['GET /api/membership-audit/bg-attestations', 'isSysadmin', 'OrgMembershipProcess', ctx()],
        ['POST /api/membership-audit/person-agreement', 'isSysadmin', 'OrgMembershipProcess', ctx()],
        ['GET /api/membership/reviews', 'isBackgroundCheckReviewer', 'OrgMembershipProcess', ctx()],
    ];

    it.each(staffViews)('%s as %s receives no hardship field', (endpoint, role, model, c) => {
        const row = model === 'ProgramParticipant' ? participantRow : processRow;
        const out = stripValue(model, row, tokensFor(endpoint, role), c) as Record<string, unknown>;
        for (const f of HARDSHIP_FIELDS[model]) expect(out).not.toHaveProperty(f);
    });

    it.each([
        'GET /api/membership-ops/applications',
        'GET /api/membership-audit/bg-attestations',
    ])('%s still gives a sysadmin the application state it works from', (endpoint) => {
        const out = stripValue('OrgMembershipProcess', processRow, tokensFor(endpoint, 'isSysadmin'), ctx()) as Record<string, unknown>;
        expect(out.status).toBe('PENDING_PAYMENT');
        expect(out.bgClearedAt).toBe('2026-01-05T00:00:00.000Z');
    });

    it('the program page still gives a sysadmin the internal order id beside the stripped request', () => {
        const out = stripValue('ProgramParticipant', participantRow, tokensFor(PROGRAM_PAGE, 'isSysadmin'), ctx()) as Record<string, unknown>;
        expect(out.shopifyOrderId).toBe('1001');
        expect(out.status).toBe('PENDING');
    });
});

describe('hardship tier: the Board and finance keep it', () => {
    it.each<[string, Role]>([
        [PAYMENT_PLANS, 'isFinance'],
        [PAYMENT_PLANS, 'isBoardMember'],
    ])('%s as %s receives every ProgramParticipant hardship field', (endpoint, role) => {
        const out = stripValue('ProgramParticipant', participantRow, tokensFor(endpoint, role), ctx()) as Record<string, unknown>;
        for (const f of HARDSHIP_FIELDS.ProgramParticipant) {
            expect(out[f]).toBe(participantRow[f]);
        }
    });

    it.each<[string, Role]>([
        [MEMBERSHIP_PAYMENT_PLANS, 'isFinance'],
        [MEMBERSHIP_PAYMENT_PLANS, 'isBoardMember'],
    ])('%s as %s receives every OrgMembershipProcess hardship field', (endpoint, role) => {
        const out = stripValue('OrgMembershipProcess', processRow, tokensFor(endpoint, role), ctx()) as Record<string, unknown>;
        for (const f of HARDSHIP_FIELDS.OrgMembershipProcess) {
            expect(out[f]).toBe(processRow[f]);
        }
    });
});

describe('hardship tier: the decided requests on the Past views', () => {
    const PAST = {
        ProgramPaymentPlanDecision: `${PAYMENT_PLANS}/past`,
        MembershipPaymentPlanDecision: `${MEMBERSHIP_PAYMENT_PLANS}/past`,
    } as const;
    // Each row names the caller (person 501, household 3) so an own-scope binding would match it.
    const decisionRows = {
        ProgramPaymentPlanDecision: { id: 1, programId: 7, personId: 501, personName: 'Sam', programName: 'Robotics', outcome: 'APPROVED', decidedAt: '2026-01-07T00:00:00.000Z', decidedById: 9, decidedByName: 'Pat' },
        MembershipPaymentPlanDecision: { id: 2, processId: 12, householdId: 3, householdName: 'Lee', outcome: 'DENIED', decidedAt: '2026-01-07T00:00:00.000Z', decidedById: 9, decidedByName: 'Pat' },
    } as const;
    const models = Object.keys(PAST) as Array<keyof typeof PAST>;
    const caller = ctx({ selfId: 501, householdId: 3, ledHouseholdMemberIds: new Set([501]) });

    it.each(models.flatMap((m) => (['isFinance', 'isBoardMember'] as const).map((role) => [m, role] as const)))(
        '%s as %s keeps the outcome and its date',
        (model, role) => {
            const out = stripValue(model, decisionRows[model], tokensFor(PAST[model], role), ctx()) as Record<string, unknown>;
            for (const f of HARDSHIP_FIELDS[model]) expect(out[f]).toBe(decisionRows[model][f]);
        },
    );

    it.each(models)('%s loses the outcome and its date under the same view without the hardship token', (model) => {
        const tokens = tokensFor(PAST[model], 'isFinance').filter((t) => t !== 'everyones:hardship');
        const out = stripValue(model, decisionRows[model], tokens, ctx()) as Record<string, unknown>;
        for (const f of HARDSHIP_FIELDS[model]) expect(out).not.toHaveProperty(f);
        expect(out.decidedByName).toBe('Pat');
    });

    it.each(models)('%s holds no own scope, so no family token reaches its outcome', (model) => {
        expect([...scopesHeld(model, decisionRows[model], caller)]).toEqual(['everyones']);
        const familyTokens: readonly Token[] = ['their_own:hardship', 'their_households:hardship', 'led_households:hardship', 'public'];
        const out = stripValue(model, decisionRows[model], familyTokens, caller) as Record<string, unknown>;
        for (const f of HARDSHIP_FIELDS[model]) expect(out).not.toHaveProperty(f);
    });
});

describe('hardship tier: payment-plan requests and the payments they approve', () => {
    const requestRow = {
        id: 40,
        processId: 12,
        kind: 'PAYMENT_PLAN',
        year: 2026,
        requestedById: 501,
        requestedAt: '2026-01-06T00:00:00.000Z',
        outcome: 'APPROVED',
        decidedById: 9,
        decidedAt: '2026-01-07T00:00:00.000Z',
        reason: 'Two incomes lost',
        state: 'APPROVED',
    };
    const paymentRow = { id: 70, processId: 12, kind: 'PLAN_CERTIFIED', membershipYear: 2026, planRequestId: 40, paying: true };
    const processWithRows = { ...processRow, paymentPlanRequests: [{ ...requestRow, payments: [paymentRow] }], payments: [paymentRow] };

    it('the queue declares the request among the records it returns', () => {
        expect(getRoute(MEMBERSHIP_PAYMENT_PLANS)?.returns).toContain('PaymentPlanRequest');
    });

    it.each<Role>(['isFinance', 'isBoardMember'])('the queue as %s keeps every request field and the plan a payment came from', (role) => {
        const tokens = tokensFor(MEMBERSHIP_PAYMENT_PLANS, role);
        const request = stripValue('PaymentPlanRequest', { ...requestRow, payments: [paymentRow] }, tokens, ctx()) as Record<string, unknown>;
        for (const f of HARDSHIP_FIELDS.PaymentPlanRequest) expect(request[f]).toBe(requestRow[f]);
        expect(request.payments).toEqual([paymentRow]);
    });

    it('the queue without the hardship token keeps only the request id and drops the plan a payment came from', () => {
        const tokens = tokensFor(MEMBERSHIP_PAYMENT_PLANS, 'isFinance').filter((t) => t !== 'everyones:hardship');
        const request = stripValue('PaymentPlanRequest', { ...requestRow, payments: [paymentRow] }, tokens, ctx()) as Record<string, unknown>;
        for (const f of HARDSHIP_FIELDS.PaymentPlanRequest) expect(request).not.toHaveProperty(f);
        expect(request.id).toBe(40);
        const [payment] = request.payments as Record<string, unknown>[];
        for (const f of HARDSHIP_FIELDS.MembershipPayment) expect(payment).not.toHaveProperty(f);
        expect(payment.kind).toBe('PLAN_CERTIFIED');
    });

    const staffApplicationViews: Array<[string, Role]> = [
        ['GET /api/membership-ops/applications', 'isSysadmin'],
        ['GET /api/membership-ops/applications', 'isBoardMember'],
        ['GET /api/membership-audit/bg-attestations', 'isSysadmin'],
        ['POST /api/membership-audit/person-agreement', 'isSysadmin'],
        ['GET /api/membership/reviews', 'isBackgroundCheckReviewer'],
    ];

    it.each(staffApplicationViews)('%s as %s drops the request and payment hardship fields nested in an application', (endpoint, role) => {
        const out = stripValue('OrgMembershipProcess', processWithRows, tokensFor(endpoint, role), ctx()) as Record<string, unknown>;
        for (const request of (out.paymentPlanRequests ?? []) as Record<string, unknown>[]) {
            for (const f of HARDSHIP_FIELDS.PaymentPlanRequest) expect(request).not.toHaveProperty(f);
            for (const payment of (request.payments ?? []) as Record<string, unknown>[]) {
                for (const f of HARDSHIP_FIELDS.MembershipPayment) expect(payment).not.toHaveProperty(f);
            }
        }
        for (const payment of (out.payments ?? []) as Record<string, unknown>[]) {
            for (const f of HARDSHIP_FIELDS.MembershipPayment) expect(payment).not.toHaveProperty(f);
        }
    });

    describe('the Past view names the request a decision row decided', () => {
        const PAST = `${MEMBERSHIP_PAYMENT_PLANS}/past`;
        const KEY = 'MembershipPaymentPlanDecision';
        const declarations = (getRoute(PAST)?.financeView?.records ?? []).filter((r) => r.key === KEY);
        const decision = { id: 'request:40', processId: 12, householdId: 3, householdName: 'Lee', outcome: 'APPROVED', decidedAt: '2026-01-07T00:00:00.000Z', decidedById: 9, decidedByName: 'Pat' };

        it('a row with a requestId names its application and its request', () => {
            const row = stripValue(KEY, { ...decision, requestId: 40 }, tokensFor(PAST, 'isFinance'), ctx()) as Record<string, unknown>;
            expect(row.requestId).toBe(40);
            expect(rowRecords(KEY, row, declarations, {})).toEqual([
                { ref: 'OrgMembershipProcess:12', fields: ['outcome', 'decidedAt'] },
                { ref: 'PaymentPlanRequest:40', fields: ['outcome', 'decidedAt'] },
            ]);
        });

        it('a row with no requestId names its application alone', () => {
            const row = stripValue(KEY, decision, tokensFor(PAST, 'isFinance'), ctx()) as Record<string, unknown>;
            expect(rowRecords(KEY, row, declarations, {})).toEqual([
                { ref: 'OrgMembershipProcess:12', fields: ['outcome', 'decidedAt'] },
            ]);
        });
    });
});

describe('hardship tier: the family keeps its own view', () => {
    it("a household lead reads the request on their own household's enrollments and no one else's", () => {
        const tokens = tokensFor(MY_PROGRAMS, 'householdLead');
        expect(tokens.filter((t) => t.endsWith(':hardship'))).toEqual(['led_households:hardship']);
        const lead = ctx({ ledHouseholdMemberIds: new Set([501]) });
        const own = stripValue('MyProgramEnrollment', { programId: 7, personId: 501, isPaymentPlanRequested: true }, tokens, lead) as Record<string, unknown>;
        expect(own.isPaymentPlanRequested).toBe(true);
        const other = stripValue('MyProgramEnrollment', { programId: 7, personId: 502, isPaymentPlanRequested: true }, tokens, lead) as Record<string, unknown>;
        expect(other).not.toHaveProperty('isPaymentPlanRequested');
    });

    it.each([HOUSEHOLD_INTAKE, MEMBERSHIP_PAGE])(
        "%s gives a household lead the request on their own household's application and no other",
        (endpoint) => {
            const tokens = tokensFor(endpoint, 'householdLead');
            expect(tokens.filter((t) => t.endsWith(':hardship'))).toEqual(['their_households:hardship']);
            const lead = ctx({ selfId: 501, householdId: 3 });
            const own = stripValue('IntakeProcess', { householdId: 3, id: 12, isPaymentPlanRequested: true }, tokens, lead) as Record<string, unknown>;
            expect(own.isPaymentPlanRequested).toBe(true);
            const other = stripValue('IntakeProcess', { householdId: 4, id: 13, isPaymentPlanRequested: true }, tokens, lead) as Record<string, unknown>;
            expect(other).not.toHaveProperty('isPaymentPlanRequested');
        },
    );

    it.each([HOUSEHOLD_INTAKE, MEMBERSHIP_PAGE])('%s gives any other session no hardship grant', (endpoint) => {
        expect(tokensFor(endpoint, 'authenticated').some((t) => t.endsWith(':hardship'))).toBe(false);
    });

    it('any other session gets no hardship grant on its enrollments', () => {
        expect(tokensFor(MY_PROGRAMS, 'authenticated').some((t) => t.endsWith(':hardship'))).toBe(false);
    });

    it('a their_own:hardship grant reaches the person themself and no one else', () => {
        const tokens: readonly Token[] = ['their_own:hardship', 'public'];
        const self = stripValue('ProgramParticipant', participantRow, tokens, ctx({ selfId: 501 })) as Record<string, unknown>;
        expect(self.isPaymentPlanRequested).toBe(true);
        expect(scopesHeld('ProgramParticipant', participantRow, ctx({ selfId: 502 })).has('their_own')).toBe(false);
        const other = stripValue('ProgramParticipant', participantRow, tokens, ctx({ selfId: 502 })) as Record<string, unknown>;
        expect(other).not.toHaveProperty('isPaymentPlanRequested');
    });
});
