/**
 * @jest-environment node
 */
import prisma from '@/lib/prisma';
import { refreshAllCheckGates } from '@/lib/membership/checkGate';

const mockTx = { orgMembershipProcess: { findMany: jest.fn().mockResolvedValue([]) } };

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { orgMembershipProcess: { findMany: jest.fn() }, $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(mockTx)) },
}));
jest.mock('@/lib/lockOrder', () => ({ lockProcessRows: jest.fn() }));
jest.mock('@/lib/logger', () => ({ ...jest.requireActual('@/lib/logger'), logBackendError: jest.fn() }));
jest.mock('@/lib/membership/householdStatus', () => ({ lockAndFindDeniedHousehold: jest.fn().mockResolvedValue(null) }));

describe('refreshAllCheckGates', () => {
    it('refreshes every other household when one fails, each once', async () => {
        const open = [5, 6, 5, 7].map((householdId) => ({ orgMembership: { householdId } }));
        jest.mocked(prisma.orgMembershipProcess.findMany).mockResolvedValue(open as unknown as Awaited<ReturnType<typeof prisma.orgMembershipProcess.findMany>>);
        jest.mocked(prisma.$transaction).mockRejectedValueOnce(new Error('lock timeout'));

        await expect(refreshAllCheckGates()).resolves.toBeUndefined();

        const refreshed = mockTx.orgMembershipProcess.findMany.mock.calls.flatMap(([{ where }]) => (where.orgMembership ? [where.orgMembership.householdId.in] : []));
        expect(refreshed).toEqual([[6], [7]]);
    });
});
