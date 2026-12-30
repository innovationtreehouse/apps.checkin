/**
 * @jest-environment node
 *
 * Announcing a program that opens: the email blast goes out only once its claim is
 * stored, and a failure never reaches the save that opened the program.
 */
import prisma from '@/lib/prisma';
import { notifyNewProgramAnnounced } from '@/lib/notifications';
import { maybeAnnounceOnOpen } from '@/lib/programAnnounce';

jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn(), info: jest.fn() } }));
jest.mock('@/lib/notifications', () => ({ notifyNewProgramAnnounced: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { $transaction: jest.fn() } }));

const opened = {
    phase: 'UPCOMING' as const, enrollmentStatus: 'OPEN' as const, announceOnOpen: true, name: 'Robotics',
    startAt: new Date('2099-10-01'), endAt: new Date('2099-12-01'), appliesToYear: 2099,
};
const open = () => maybeAnnounceOnOpen({ programId: 5, before: { phase: 'PLANNING', enrollmentStatus: 'OPEN' }, after: opened, actorId: 1 });

beforeEach(() => jest.clearAllMocks());

it('emails members once the claim is stored', async () => {
    (prisma.$transaction as jest.Mock).mockResolvedValueOnce(true);
    await open();
    expect(notifyNewProgramAnnounced).toHaveBeenCalledWith(opened);
});

it('emails nobody and does not throw when the claim cannot be stored', async () => {
    (prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    await expect(open()).resolves.toBeUndefined();
    expect(notifyNewProgramAnnounced).not.toHaveBeenCalled();
});
