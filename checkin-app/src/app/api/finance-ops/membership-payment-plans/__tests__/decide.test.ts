/**
 * @jest-environment node
 */
/**
 * Who decides a membership scholarship / payment-plan request: POST approve and
 * POST refuse accept a finance holder, refuse one in the household's own
 * household, and refuse a Board member who is not finance. certifyPaymentPlan's
 * own role and household checks are covered in lib/membership/__tests__/payment.test.ts.
 */
import { getServerSession } from 'next-auth/next';
import { certifyPaymentPlan } from '@/lib/membership/payment';
import { POST as approve } from '../route';
import { POST as refuse } from '../refuse/route';

jest.mock('@/lib/membership/paymentRows');
jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/membership/payment', () => ({
    ...jest.requireActual('@/lib/membership/payment'),
    certifyPaymentPlan: jest.fn().mockResolvedValue(undefined),
}));

const FINANCE_HOUSEHOLD = 50;
const FAMILY_HOUSEHOLD = 9;
const ACTOR = 5;
const PROCESS = 7;

let familyHousehold = FAMILY_HOUSEHOLD;

const tx = {
    orgMembershipProcess: { updateMany: jest.fn() },
    auditLog: { create: jest.fn() },
};
const prismaMock = {
    person: { findUnique: jest.fn() },
    orgMembershipProcess: { findUnique: jest.fn() },
    $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
};
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: { findUnique: (...a: unknown[]) => prismaMock.person.findUnique(...a) },
        orgMembershipProcess: { findUnique: (...a: unknown[]) => prismaMock.orgMembershipProcess.findUnique(...a) },
        $transaction: (fn: (t: typeof tx) => Promise<unknown>) => prismaMock.$transaction(fn),
    },
}));

const mockSession = jest.mocked(getServerSession);
const asUser = (user: Record<string, unknown>) => mockSession.mockResolvedValue({ user: { id: ACTOR, ...user } });

const post = (path: string, body: Record<string, unknown>) =>
    new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify(body) });
const approveReq = () => post('/api/finance-ops/membership-payment-plans', { processId: PROCESS, reason: 'Plan agreed' });
const refuseReq = () => post('/api/finance-ops/membership-payment-plans/refuse', { processId: PROCESS });

beforeEach(() => {
    jest.clearAllMocks();
    familyHousehold = FAMILY_HOUSEHOLD;
    prismaMock.person.findUnique.mockResolvedValue({ householdId: FINANCE_HOUSEHOLD });
    prismaMock.orgMembershipProcess.findUnique.mockImplementation(() =>
        Promise.resolve({ orgMembership: { householdId: familyHousehold } }));
    tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
    tx.auditLog.create.mockResolvedValue({});
});

describe('POST approve', () => {
    it('lets a finance holder decide, as a request decision', async () => {
        asUser({ isFinance: true });
        expect((await approve(approveReq())).status).toBe(200);
        expect(certifyPaymentPlan).toHaveBeenCalledWith(PROCESS, ACTOR, { reason: 'Plan agreed', requireRequested: true });
    });

    it('refuses a Board member who is not finance', async () => {
        asUser({ isBoardMember: true, isFinance: false });
        expect((await approve(approveReq())).status).toBe(403);
        expect(certifyPaymentPlan).not.toHaveBeenCalled();
    });
});

describe('POST refuse', () => {
    it('lets a finance holder decide, recording them as the actor', async () => {
        asUser({ isFinance: true });
        expect((await refuse(refuseReq())).status).toBe(200);
        expect(tx.orgMembershipProcess.updateMany).toHaveBeenCalled();
        expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ actorId: ACTOR }) }));
    });

    it("refuses a finance holder in the household's own household", async () => {
        familyHousehold = FINANCE_HOUSEHOLD;
        asUser({ isFinance: true });
        expect((await refuse(refuseReq())).status).toBe(403);
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('refuses a Board member who is not finance', async () => {
        asUser({ isBoardMember: true, isFinance: false });
        expect((await refuse(refuseReq())).status).toBe(403);
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });
});
