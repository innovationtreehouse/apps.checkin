/**
 * @jest-environment node
 */
import { leaderlessProgramsCheck } from '../leaderlessCheck';

const queryRaw = jest.fn();
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { $queryRaw: (...a: unknown[]) => queryRaw(...a) } }));

const counts = (programs: number, sessions: number) => queryRaw.mockResolvedValue([{ programs, sessions }]);

describe('leaderlessProgramsCheck', () => {
    it('is ok and reads zero when every program and session has a leader', async () => {
        counts(0, 0);
        expect(await leaderlessProgramsCheck()).toEqual({
            id: 'programs-without-leader',
            label: 'Programs or sessions with no leader',
            ok: true,
            detail: '0 programs, 0 sessions',
        });
        expect(queryRaw.mock.calls[0][0].join('')).toContain('"leadMentorId" IS NULL');
    });

    it('fails with the counts when a program or session has no leader', async () => {
        counts(0, 1);
        const row = await leaderlessProgramsCheck();
        expect(row.ok).toBe(false);
        expect(row.detail).toBe('0 programs, 1 session have no leader. Name a leader on each.');
    });

    it('fails, naming the error, when the count cannot be read', async () => {
        queryRaw.mockRejectedValue(new Error('db down'));
        const row = await leaderlessProgramsCheck();
        expect(row.ok).toBe(false);
        expect(row.detail).toBe('Could not count them: db down.');
    });
});
