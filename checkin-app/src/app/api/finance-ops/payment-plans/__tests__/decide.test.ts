/**
 * @jest-environment node
 */
/**
 * Who decides a program scholarship / payment-plan request: POST approve and
 * POST refuse accept a finance holder, refuse one in the family's own household,
 * and refuse a Board member who is not finance.
 */
import { getServerSession } from 'next-auth/next';
import { POST as approve } from '../route';
import { POST as refuse } from '../refuse/route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const FINANCE_HOUSEHOLD = 50;
const FAMILY_HOUSEHOLD = 9;
const ACTOR = 5;
const KID = 2;
const PROGRAM = 1;

const householdOf: Record<number, number> = { [ACTOR]: FINANCE_HOUSEHOLD, [KID]: FAMILY_HOUSEHOLD };

const tx = {
    $queryRawUnsafe: jest.fn(),
    programParticipant: { updateMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
};
const prismaMock = {
    person: {
        findUnique: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve({ householdId: householdOf[where.id] })),
        findFirst: jest.fn().mockResolvedValue(null),
    },
    $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
};
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: {
            findUnique: (...a: unknown[]) => prismaMock.person.findUnique(...(a as [{ where: { id: number } }])),
            findFirst: (...a: unknown[]) => prismaMock.person.findFirst(...a),
        },
        $transaction: (fn: (t: typeof tx) => Promise<unknown>) => prismaMock.$transaction(fn),
    },
}));

const mockSession = jest.mocked(getServerSession);
const asUser = (user: Record<string, unknown>) => mockSession.mockResolvedValue({ user: { id: ACTOR, ...user } });

const post = (path: string) =>
    new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify({ programId: PROGRAM, personId: KID }) });

const routes = [
    ['approve', approve, '/api/finance-ops/payment-plans'],
    ['refuse', refuse, '/api/finance-ops/payment-plans/refuse'],
] as const;

beforeEach(() => {
    jest.clearAllMocks();
    householdOf[KID] = FAMILY_HOUSEHOLD;
    tx.$queryRawUnsafe.mockResolvedValue([]);
    tx.programParticipant.updateMany.mockResolvedValue({ count: 1 });
    const held = { status: 'PENDING', isPaymentPlanRequested: true, inventoryHeldAt: new Date(), paymentPlanDeniedAt: null };
    tx.programParticipant.findFirst.mockResolvedValue(held);
    tx.programParticipant.findUnique.mockResolvedValue(held);
    tx.auditLog.create.mockResolvedValue({});
});

describe.each(routes)('POST %s', (_label, route, path) => {
    it('lets a finance holder decide, recording them as the actor', async () => {
        asUser({ isFinance: true });
        expect((await route(post(path))).status).toBe(200);
        expect(tx.programParticipant.updateMany).toHaveBeenCalled();
        expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ actorId: ACTOR }) }));
    });

    it("refuses a finance holder in the family's own household", async () => {
        householdOf[KID] = FINANCE_HOUSEHOLD;
        asUser({ isFinance: true });
        expect((await route(post(path))).status).toBe(403);
        expect(tx.programParticipant.updateMany).not.toHaveBeenCalled();
    });

    it('refuses a Board member who is not finance', async () => {
        asUser({ isBoardMember: true, isFinance: false });
        expect((await route(post(path))).status).toBe(403);
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });
});
