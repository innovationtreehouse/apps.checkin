/**
 * @jest-environment node
 */
import { membershipPaymentPlanHistory } from '../paymentPlanHistory';
import { PAST_PAGE_SIZE } from '../paymentPlanHistoryPage';

type Where = { id?: { in: number[] }; orgMembership?: unknown; manualPaymentById?: unknown };
type Args = { where: Where };

const db = {
    auditLog: { findMany: jest.fn() },
    orgMembershipProcess: { findMany: jest.fn() },
    person: { findMany: jest.fn() },
};
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: new Proxy({}, { get: (_t, model: string) => db[model as keyof typeof db] }) }));

// More undated approvals than one page holds: every one ties on the date.
const undated = Array.from({ length: PAST_PAGE_SIZE + 5 }, (_, i) => ({ id: i + 1, manualPaymentById: 99, paidAt: null }));

beforeEach(() => {
    jest.clearAllMocks();
    db.auditLog.findMany.mockResolvedValue([]);
    db.person.findMany.mockResolvedValue([]);
});

function stampedInOrder(rows: typeof undated) {
    db.orgMembershipProcess.findMany.mockImplementation(async ({ where }: Args) => {
        if (where.manualPaymentById) return rows;
        if (where.orgMembership) return [];
        return (where.id?.in ?? []).map((id) => ({ id, orgMembership: null }));
    });
}

describe('payment-plan history paging', () => {
    it('shows every tied decision once across pages, whatever order the database returns', async () => {
        stampedInOrder(undated);
        const first = await membershipPaymentPlanHistory(0, true);
        stampedInOrder([...undated].reverse());
        const second = await membershipPaymentPlanHistory(1, true);

        const ids = [...first, ...second].map((r) => r.processId);
        expect(ids).toHaveLength(undated.length);
        expect(new Set(ids).size).toBe(undated.length);
    });
});
