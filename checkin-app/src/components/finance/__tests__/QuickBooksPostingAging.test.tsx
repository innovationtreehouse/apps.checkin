import { agingLine } from '../QuickBooksPostingAging';

describe('QuickBooks posting aging line', () => {
    it('says none have waited past the threshold', () => {
        expect(agingLine({ thresholdDays: 7, aged: [] })).toBe('No record has waited more than 7 days to post to QuickBooks.');
    });

    it('counts the records past the threshold', () => {
        const row = { lane: 'income' as const, id: '31', readyAt: '2026-11-20T12:00:00.000Z', ageDays: 22 };
        expect(agingLine({ thresholdDays: 7, aged: [row] })).toBe('1 record has waited more than 7 days to post to QuickBooks, oldest first.');
        expect(agingLine({ thresholdDays: 10, aged: [row, { ...row, id: '32' }] })).toBe('2 records have waited more than 10 days to post to QuickBooks, oldest first.');
    });
});
