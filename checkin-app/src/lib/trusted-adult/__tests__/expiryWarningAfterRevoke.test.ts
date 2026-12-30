/**
 * The nightly warning goes only to a family whose approval still stands when the warning is
 * written, not to one whose approval was revoked after the sweep listed it.
 */
type Row = { id: number; status: string; expiryWarningSentAt: Date | null };
const mockStored: { row: Row } = { row: { id: 1, status: 'APPROVED', expiryWarningSentAt: null } };
/** Applies the write only when the stored row meets every plain value in `where`, as the database would. */
const mockUpdateMany = jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
    const row = mockStored.row as unknown as Record<string, unknown>;
    const misses = Object.entries(where).some(([key, want]) => (want === null || typeof want !== 'object') && key in row && row[key] !== want);
    if (misses) return { count: 0 };
    Object.assign(mockStored.row, data);
    return { count: 1 };
});
const mockTx = {
    $queryRaw: jest.fn(async () => [mockStored.row]),
    trustedAdultReview: { updateMany: mockUpdateMany, findUnique: jest.fn(async () => mockStored.row), findUniqueOrThrow: jest.fn(async () => mockStored.row), findFirst: jest.fn(async () => mockStored.row) },
};
const mockDb = {
    trustedAdultReview: { findMany: jest.fn() },
    $transaction: jest.fn((fn: (tx: typeof mockTx) => Promise<unknown>) => fn(mockTx)),
};
jest.mock('@/lib/prisma', () => ({ __esModule: true, get default() { return mockDb; } }));
jest.mock('@/lib/emailOutbox', () => ({ enqueueToList: jest.fn(), enqueueToHouseholdLeads: jest.fn(async () => [51]), deliverOutbox: jest.fn() }));
jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));

import { enqueueToHouseholdLeads } from '@/lib/emailOutbox';
import { runExpirySweep } from '@/lib/trusted-adult/service';

/** The sweep lists approval 1, ending in ten days; by the time it writes, the row's status is `statusNow`. */
async function sweepWhen(statusNow: string) {
    mockStored.row = { id: 1, status: statusNow, expiryWarningSentAt: null };
    mockDb.trustedAdultReview.findMany
        .mockResolvedValueOnce([{ trustedAdultId: 1 }])
        .mockResolvedValueOnce([{ id: 1, trustedAdultId: 1, householdId: 1, reviewBy: new Date('2026-06-11T12:00:00Z'), expiryWarningSentAt: null }])
        .mockResolvedValueOnce([]); // nothing has lapsed
    return runExpirySweep(new Date('2026-06-01T12:00:00Z'));
}

beforeEach(() => jest.clearAllMocks());

it('control: an approval that still stands gets its warning', async () => {
    expect(await sweepWhen('APPROVED')).toEqual({ warned: 1, expired: 0, failed: 0 });
    expect(enqueueToHouseholdLeads).toHaveBeenCalledTimes(1);
});

it('an approval revoked after the sweep listed it gets no warning', async () => {
    expect(await sweepWhen('REVOKED')).toEqual({ warned: 0, expired: 0, failed: 0 });
    expect(enqueueToHouseholdLeads).not.toHaveBeenCalled();
});
