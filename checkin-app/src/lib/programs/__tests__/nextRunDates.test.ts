/**
 * @jest-environment node
 *
 * startNextRun refuses a start or end date the calendar lacks before writing anything.
 */
import prisma from '@/lib/prisma';
import { startNextRun } from '@/lib/programs/nextRun';
import { resolveProgramYear } from '@/lib/programs/update';

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { program: { findUnique: jest.fn() }, person: { findUniqueOrThrow: jest.fn() }, $transaction: jest.fn() },
}));
jest.mock('@/lib/programs/update', () => ({
    ...jest.requireActual('@/lib/programs/update'),
    resolveProgramYear: jest.fn(async () => ({ ok: false, message: 'year stop' })),
}));

const actor = { id: 1, isBoardMember: true };
const valid = { startAt: '2099-04-01', endAt: '2099-06-30' };

beforeEach(() => {
    jest.clearAllMocks();
    (prisma.program.findUnique as jest.Mock).mockResolvedValue({ id: 5, name: 'Robotics', leadMentorId: 7, nextRun: null, administrators: [] });
    (prisma.person.findUniqueOrThrow as jest.Mock).mockResolvedValue({ id: 7, householdId: 3, email: 'lead@example.com' });
});

it.each([
    ['startAt', 'Invalid start date'],
    ['endAt', 'Invalid end date'],
])('refuses an impossible %s with 400', async (field, message) => {
    await expect(startNextRun(5, { ...valid, [field]: '2099-02-31' }, actor)).rejects.toMatchObject({ status: 400, message });
    expect(prisma.$transaction).not.toHaveBeenCalled();
});

it('reads valid dates as UTC midnight', async () => {
    await expect(startNextRun(5, valid, actor)).rejects.toMatchObject({ message: 'year stop' });
    expect(resolveProgramYear).toHaveBeenCalledWith(expect.objectContaining({ startAt: new Date('2099-04-01'), endAt: new Date('2099-06-30') }));
});
