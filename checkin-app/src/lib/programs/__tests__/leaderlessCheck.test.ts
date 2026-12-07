/**
 * @jest-environment node
 */
import prisma from '@/lib/prisma';
import { leaderlessProgramsCheck } from '../leaderlessCheck';

const counts = (programs: number, sessions: number) => {
    prisma.program.count = jest.fn().mockResolvedValue(programs);
    prisma.programInstance.count = jest.fn().mockResolvedValue(sessions);
};

describe('leaderlessProgramsCheck', () => {
    it('is ok and reads zero when every program and session has a leader', async () => {
        counts(0, 0);
        expect(await leaderlessProgramsCheck()).toEqual({
            id: 'programs-without-leader',
            label: 'Programs or sessions with no leader',
            ok: true,
            detail: '0 programs, 0 sessions',
        });
        expect(prisma.program.count).toHaveBeenCalledWith({ where: { leadMentorId: null } });
        expect(prisma.programInstance.count).toHaveBeenCalledWith({ where: { leadMentorId: null } });
    });

    it('fails with the counts when a program or session has no leader', async () => {
        counts(0, 1);
        const row = await leaderlessProgramsCheck();
        expect(row.ok).toBe(false);
        expect(row.detail).toBe('0 programs, 1 session have no leader. Name a leader on each.');
    });

    it('fails, naming the error, when the count cannot be read', async () => {
        prisma.program.count = jest.fn().mockRejectedValue(new Error('db down'));
        prisma.programInstance.count = jest.fn().mockResolvedValue(0);
        const row = await leaderlessProgramsCheck();
        expect(row.ok).toBe(false);
        expect(row.detail).toBe('Could not count them: db down.');
    });
});
