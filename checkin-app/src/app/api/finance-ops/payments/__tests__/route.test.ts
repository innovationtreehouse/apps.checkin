/**
 * @jest-environment node
 */
/**
 * Unit tests for GET /api/finance-ops/payments through the REAL handler(): the
 * finance-or-board gate, the response shape (one row per open exception, with the live
 * mirror amounts, the order's name, its reason and its panel), and that the mirror's
 * buyer columns never reach the wire even when a mirror row carries them.
 */
import type { NextRequest } from 'next/server';
import { GET } from '../route';

jest.mock('@/lib/finance/financeViewLog', () => ({
    ...jest.requireActual('@/lib/finance/financeViewLog'),
    recordFinanceViewCall: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const prismaMock = {
    paymentException: { findMany: jest.fn() },
    orgMembershipProcess: { findMany: jest.fn() },
    person: { findMany: jest.fn(), findUnique: jest.fn() },
    program: { findMany: jest.fn() },
    personMerge: { findMany: jest.fn(), findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
};
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        paymentException: { findMany: (...a: unknown[]) => prismaMock.paymentException.findMany(...a) },
        orgMembershipProcess: { findMany: (...a: unknown[]) => prismaMock.orgMembershipProcess.findMany(...a) },
        person: {
            findMany: (...a: unknown[]) => prismaMock.person.findMany(...a),
            findUnique: (...a: unknown[]) => prismaMock.person.findUnique(...a),
        },
        program: { findMany: (...a: unknown[]) => prismaMock.program.findMany(...a) },
        personMerge: {
            findMany: (...a: unknown[]) => prismaMock.personMerge.findMany(...a),
            findUnique: (...a: unknown[]) => prismaMock.personMerge.findUnique(...a),
        },
        auditLog: { create: (...a: unknown[]) => prismaMock.auditLog.create(...a) },
    },
}));

const ordersByLegacyIdsMock = jest.fn();
jest.mock('@/lib/shopifyRead/client', () => ({
    ordersByLegacyIds: (...a: unknown[]) => ordersByLegacyIdsMock(...a),
    orderAttr: (o: { noteAttributes: { key: string; value: string | null }[] | null }, key: string) =>
        o.noteAttributes?.find((a) => a.key === key)?.value ?? null,
}));

const diagnoseMock = jest.fn();
jest.mock('@/lib/finance/reconcile/diagnose', () => ({
    diagnose: (...a: unknown[]) => diagnoseMock(...a),
}));
const orderPanelsMock = jest.fn();
jest.mock('@/lib/finance/reconcile/orderPanel', () => ({
    orderPanels: (...a: unknown[]) => orderPanelsMock(...a),
}));

const panel = {
    customerEmail: 'buyer@example.com',
    processedAt: null,
    attributes: [{ key: 'Program_ID', value: '3' }, { key: 'CheckMeIn_Checkout_Sig', value: null }],
    lines: [{ title: 'Robotics', quantity: 1, currentQuantity: 1, variantId: '555', sellsAs: 'Robotics' }],
    relatedOrders: [],
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockSession = require('next-auth/next').getServerSession;

const req = () => new Request('http://localhost/api/finance-ops/payments') as unknown as NextRequest;

const detectedAt = new Date('2026-10-01T12:00:00Z');

beforeEach(() => {
    jest.clearAllMocks();
    prismaMock.paymentException.findMany.mockResolvedValue([
        { id: 1, kind: 'REFUND', severity: 'WARN', status: 'OPEN', shopifyOrderId: '900', processId: null, programId: 3, personId: 4, detectedAt, resolutionNote: 'internal note', evidence: 'refunded=5000;disputes=0;cancelled=', reason: 'Shopify shows $50.00 refunded on the order after it paid for this.' },
    ]);
    diagnoseMock.mockResolvedValue({ reason: 'worked out now', asOfNow: true });
    orderPanelsMock.mockImplementation(async (orders: { legacyId: string }[]) => new Map(orders.map((o) => [o.legacyId, panel])));
    prismaMock.orgMembershipProcess.findMany.mockResolvedValue([]);
    prismaMock.person.findMany.mockResolvedValue([{ id: 4, name: 'Pat', email: 'pat@example.com' }]);
    // The viewer (5 or 6) and the people the problems name are in different households.
    prismaMock.person.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) => ({ id: where.id, householdId: where.id === 5 || where.id === 6 ? 2 : 9 }));
    prismaMock.personMerge.findMany.mockResolvedValue([]);
    prismaMock.personMerge.findUnique.mockResolvedValue(null);
    prismaMock.program.findMany.mockResolvedValue([{ id: 3, name: 'Robotics' }]);
    ordersByLegacyIdsMock.mockResolvedValue([
        {
            orderGid: 'gid://shopify/Order/900', legacyId: '900', name: '#1042', customerEmail: 'buyer@example.com',
            financialStatus: 'REFUNDED', totalCents: 5000, subtotalCents: 5000, totalRefundedCents: 5000,
            discountCents: 0, discountCodes: [], cancelledAt: null, updatedAt: detectedAt, noteAttributes: null,
        },
    ]);
});

it('401 when unauthenticated, without reading anything', async () => {
    mockSession.mockResolvedValue(null);
    expect((await GET(req())).status).toBe(401);
    expect(prismaMock.paymentException.findMany).not.toHaveBeenCalled();
});

it.each([
    ['a plain member', { isSysadmin: false, isBoardMember: false }],
    ['a sysadmin', { isSysadmin: true, isBoardMember: false }],
])('403 for %s, without reading anything', async (_who, flags) => {
    mockSession.mockResolvedValue({ user: { id: 5, ...flags } });
    expect((await GET(req())).status).toBe(403);
    expect(prismaMock.paymentException.findMany).not.toHaveBeenCalled();
});

it('returns the queue with live mirror amounts for a board member, and no buyer columns', async () => {
    mockSession.mockResolvedValue({ user: { id: 5, isBoardMember: true } });
    const res = await GET(req());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
        {
            id: 1,
            kind: 'REFUND',
            severity: 'WARN',
            status: 'OPEN',
            shopifyOrderId: '900',
            processId: null,
            programId: 3,
            personId: 4,
            detectedAt: detectedAt.toISOString(),
            claimedByName: null,
            claimedAt: null,
            familyName: 'Pat',
            familyEmail: 'pat@example.com',
            programName: 'Robotics',
            orderName: '#1042',
            reason: 'Shopify shows $50.00 refunded on the order after it paid for this.',
            reasonAsOfNow: false,
            order: panel,
            live: { financialStatus: 'REFUNDED', totalCents: 5000, totalRefundedCents: 5000, cancelledAt: null },
            ownHousehold: false,
        },
    ]);
    expect(diagnoseMock).not.toHaveBeenCalled();
});

it('returns the same queue to finance', async () => {
    mockSession.mockResolvedValue({ user: { id: 5, isBoardMember: true } });
    const board = await (await GET(req())).json();
    mockSession.mockResolvedValue({ user: { id: 6, isFinance: true, isBoardMember: false } });
    const res = await GET(req());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(board);
    expect(board[0].familyEmail).toBe('pat@example.com');
});

it('names who claimed a claimed problem, and no one on an open one', async () => {
    mockSession.mockResolvedValue({ user: { id: 5, isBoardMember: true } });
    const claimedAt = new Date('2026-10-02T12:00:00Z');
    const claimed = { id: 1, kind: 'REFUND', severity: 'WARN', status: 'ACKNOWLEDGED', shopifyOrderId: null, processId: null, programId: null, personId: null, detectedAt, evidence: null, reason: 'Refunded.', claimedById: 8, claimedAt };
    prismaMock.paymentException.findMany.mockResolvedValue([claimed, { ...claimed, id: 2, status: 'OPEN' }]);
    prismaMock.person.findMany.mockResolvedValue([{ id: 8, name: 'Sam Lee' }]);
    const rows = await (await GET(req())).json();
    expect(rows.map((r: { claimedByName: string | null; claimedAt: string | null }) => [r.claimedByName, r.claimedAt])).toEqual([
        ['Sam Lee', claimedAt.toISOString()],
        [null, null],
    ]);
});

it('works out a reason, labelled as of now, only for a row stored without one, and never sends the evidence', async () => {
    mockSession.mockResolvedValue({ user: { id: 5, isBoardMember: true } });
    const stored = { id: 1, kind: 'UNMATCHED_ORDER', severity: 'WARN', status: 'OPEN', shopifyOrderId: '900', processId: null, programId: null, personId: null, detectedAt, evidence: null, reason: 'The order has no checkout signature.' };
    const unstored = { ...stored, id: 2, shopifyOrderId: '901', reason: null, evidence: 'refunded=0;disputes=0;cancelled=' };
    prismaMock.paymentException.findMany.mockResolvedValue([stored, unstored]);
    const rows = await (await GET(req())).json();
    expect(rows.map((r: { reason: string; reasonAsOfNow: boolean }) => [r.reason, r.reasonAsOfNow])).toEqual([
        ['The order has no checkout signature.', false],
        ['worked out now', true],
    ]);
    expect(diagnoseMock).toHaveBeenCalledTimes(1);
    expect(diagnoseMock).toHaveBeenCalledWith(unstored, null);
    expect(rows.every((r: object) => !('evidence' in r) && !('detail' in r))).toBe(true);
    expect(rows[1].order).toBeNull();
});

it('lists the row with no reason when working one out fails', async () => {
    mockSession.mockResolvedValue({ user: { id: 5, isBoardMember: true } });
    prismaMock.paymentException.findMany.mockResolvedValue([
        { id: 2, kind: 'UNMATCHED_ORDER', severity: 'WARN', status: 'OPEN', shopifyOrderId: '900', processId: null, programId: null, personId: null, detectedAt, evidence: null, reason: null },
    ]);
    diagnoseMock.mockRejectedValue(new Error('db down'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const [row] = await (await GET(req())).json();
    expect([row.reason, row.reasonAsOfNow, row.orderName]).toEqual([null, false, '#1042']);
    errorSpy.mockRestore();
});

it('lists the row without a live block when the mirror read fails', async () => {
    mockSession.mockResolvedValue({ user: { id: 5, isBoardMember: true } });
    ordersByLegacyIdsMock.mockRejectedValue(new Error('mirror down'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const [row] = await (await GET(req())).json();
    expect(row.live).toBeNull();
    expect(row.order).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith('Failed to hydrate payment-exception order amounts:', expect.any(Error));
    errorSpy.mockRestore();
});

describe('who a problem is about', () => {
    const membershipProblem = { id: 1, kind: 'ACTIVE_WITHOUT_PAYMENT', severity: 'WARN', status: 'OPEN', shopifyOrderId: null, processId: 12, programId: null, personId: null, detectedAt, evidence: null, reason: 'No payment on record.' };

    beforeEach(() => {
        mockSession.mockResolvedValue({ user: { id: 5, isBoardMember: true } });
        prismaMock.orgMembershipProcess.findMany.mockResolvedValue([
            { id: 12, orgMembership: { household: { name: 'Rivera', householdMembers: [{ name: 'Lee Rivera', email: 'lead@example.com' }] } } },
        ]);
    });

    it('names the household, with its lead to contact, for a membership problem', async () => {
        prismaMock.paymentException.findMany.mockResolvedValue([membershipProblem]);
        const [row] = await (await GET(req())).json();
        expect([row.familyName, row.familyEmail]).toEqual(['Rivera', 'lead@example.com']);
        expect(prismaMock.orgMembershipProcess.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [12] } } }));
    });

    it('keeps the name of a payer merged into someone else, and gives the household lead to contact', async () => {
        prismaMock.paymentException.findMany.mockResolvedValue([{ ...membershipProblem, personId: 4 }]);
        prismaMock.person.findMany.mockResolvedValue([]);
        prismaMock.personMerge.findMany.mockResolvedValue([{ fromId: 4, toId: 9, snapshot: { name: 'Pat Rivera', email: 'old@example.com' } }]);
        const [row] = await (await GET(req())).json();
        expect([row.familyName, row.familyEmail]).toEqual(['Pat Rivera', 'lead@example.com']);
    });
});

it('lists the row with its live amounts but no panel when building the panels fails', async () => {
    mockSession.mockResolvedValue({ user: { id: 5, isBoardMember: true } });
    orderPanelsMock.mockRejectedValue(new Error('mirror down'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const [row] = await (await GET(req())).json();
    expect(row.order).toBeNull();
    expect(row.live).toMatchObject({ financialStatus: 'REFUNDED', totalCents: 5000 });
    expect(errorSpy).toHaveBeenCalledWith('Failed to build payment-exception order panels:', expect.any(Error));
    errorSpy.mockRestore();
});

describe('ownHousehold', () => {
    const problem = { kind: 'REFUND', severity: 'WARN', status: 'OPEN', processId: null, programId: null, detectedAt, evidence: null, reason: 'Refunded.' };
    const about = (id: number, personId: number | null, shopifyOrderId: string | null) => ({ ...problem, id, personId, shopifyOrderId });
    const flags = async () => (await (await GET(req())).json()).map((r: { ownHousehold: boolean | null }) => r.ownHousehold);

    beforeEach(() => {
        mockSession.mockResolvedValue({ user: { id: 5, isBoardMember: true } });
        prismaMock.person.findMany.mockResolvedValue([
            { id: 4, name: 'Pat', email: 'pat@example.com', householdId: 9 },
            { id: 5, name: 'Viewer', email: 'viewer@example.com', householdId: 2 },
        ]);
    });

    afterEach(() => expect(prismaMock.auditLog.create).not.toHaveBeenCalled());

    it('is true on a problem about the viewer and false on one about someone else', async () => {
        prismaMock.paymentException.findMany.mockResolvedValue([about(1, 5, null), about(2, 4, '900')]);
        expect(await flags()).toEqual([true, false]);
        expect(ordersByLegacyIdsMock).toHaveBeenCalledTimes(1);
    });

    it("is true on a problem on the viewer's household's membership", async () => {
        prismaMock.paymentException.findMany.mockResolvedValue([{ ...about(1, null, null), processId: 12 }]);
        prismaMock.orgMembershipProcess.findMany.mockResolvedValue([
            { id: 12, subjectPersonId: null, orgMembership: { householdId: 2, household: { name: 'Rivera', householdMembers: [] } } },
        ]);
        expect(await flags()).toEqual([true]);
    });

    it('is null on a problem whose order could not be read, unless something else matches', async () => {
        prismaMock.paymentException.findMany.mockResolvedValue([about(1, 5, '900'), about(2, 4, '900'), about(3, 4, null)]);
        ordersByLegacyIdsMock.mockRejectedValue(new Error('mirror down'));
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        expect(await flags()).toEqual([true, null, false]);
        errorSpy.mockRestore();
    });

    it('is decided without the order when the mirror gives none: it lacks the order, or is not configured', async () => {
        prismaMock.paymentException.findMany.mockResolvedValue([about(1, 5, '901'), about(2, 4, '901')]);
        ordersByLegacyIdsMock.mockResolvedValue([]);
        expect(await flags()).toEqual([true, false]);
    });

    it('is null on the one problem whose check fails, and the list still loads', async () => {
        prismaMock.paymentException.findMany.mockResolvedValue([about(1, 77, null), about(2, 4, null)]);
        prismaMock.person.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) => {
            if (where.id === 77) throw new Error('db down');
            return { id: where.id, householdId: 2 };
        });
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        expect(await flags()).toEqual([null, false]);
        errorSpy.mockRestore();
    });
});
