/**
 * @jest-environment node
 *
 * startNextRun refuses a start or end date the calendar lacks, or a price that is
 * not a dollar amount of $0 or more, before writing anything.
 */
import prisma from '@/lib/prisma';
import { startNextRun } from '@/lib/programs/nextRun';
import { PRICE_INVALID } from '@/lib/programs/rules/programPrice';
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

it.each([
    ['a negative member price', false, { orgMemberPrice: '-5', nonOrgMemberPrice: '50' }],
    ['a negative full price', false, { orgMemberPrice: '40', nonOrgMemberPrice: '-0.01' }],
    ['a negative member price on a members-only run', true, { orgMemberPrice: '-5' }],
    ['text for a price', false, { orgMemberPrice: 'abc', nonOrgMemberPrice: '50' }],
])('refuses %s with 400', async (_label, orgMemberOnly, prices) => {
    (resolveProgramYear as jest.Mock).mockResolvedValueOnce({ ok: true, appliesToYear: 2098 });
    (prisma.program.findUnique as jest.Mock).mockResolvedValue({ id: 5, name: 'Robotics', leadMentorId: 7, orgMemberOnly, nextRun: null, administrators: [] });
    await expect(startNextRun(5, { ...valid, ...prices }, actor)).rejects.toMatchObject({ status: 400, message: PRICE_INVALID });
    expect(prisma.$transaction).not.toHaveBeenCalled();
});
