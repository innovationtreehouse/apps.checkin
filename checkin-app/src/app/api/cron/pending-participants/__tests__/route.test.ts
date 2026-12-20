/**
 * @jest-environment node
 */
import { GET } from '../route';
import prisma from '@/lib/prisma';
import { resolveHouseholdRecipients } from '@/lib/emailRecipients';
import { enqueueToEach } from '@/lib/emailOutbox';

jest.mock('@/lib/emailRecipients', () => ({ resolveHouseholdRecipients: jest.fn() }));
jest.mock('@/lib/emailOutbox', () => ({ retryDueEmails: jest.fn().mockResolvedValue(0), deliverOutbox: jest.fn(), emailListDecision: jest.fn(), enqueueToEach: jest.fn().mockResolvedValue([]) }));
jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));

const SECRET = 'cron-secret-under-test';
const DAY = 24 * 60 * 60 * 1000;

const pending = (personId: number) => ({
    programId: 7,
    personId,
    pendingSince: new Date(Date.now() - DAY - 60_000),
    person: { name: `Kid ${personId}`, householdId: personId },
    program: { name: 'Robotics', phase: 'OPEN' },
});

it("counts a day-1 warning that could not be written in the run's `failed`", async () => {
    process.env.CRON_SECRET = SECRET;
    const recordRun = jest.fn().mockResolvedValue({});
    prisma.cronRunLog.create = recordRun;
    prisma.cronRunLog.deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    prisma.programParticipant.findMany = jest.fn().mockResolvedValue([pending(1), pending(2)]);
    (resolveHouseholdRecipients as jest.Mock).mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce([]);

    const res = await GET(new Request('http://localhost/api/cron/pending-participants', { headers: { authorization: `Bearer ${SECRET}` } }));

    expect(await res.json()).toMatchObject({ warned: 1, failed: 1 });
    expect(recordRun.mock.calls[0][0].data).toMatchObject({ job: 'pending-participants', success: true, error: '1 item(s) failed' });
});

it('keys each warning by its enrollment, day and pending start, so a rerun the same day writes the same rows', async () => {
    jest.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    prisma.cronRunLog.create = jest.fn().mockResolvedValue({});
    prisma.cronRunLog.deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    const row = pending(1);
    prisma.programParticipant.findMany = jest.fn().mockResolvedValue([row]);
    (resolveHouseholdRecipients as jest.Mock).mockResolvedValue([{ email: 'lead@example.com', settings: null }]);
    const run = () => GET(new Request('http://localhost/api/cron/pending-participants', { headers: { authorization: `Bearer ${SECRET}` } }));

    await run();
    await run();

    const keys = (enqueueToEach as jest.Mock).mock.calls.map((call) => call[5]);
    expect(keys).toEqual([
        `participant.pendingWarning.day1:7:1:${row.pendingSince.getTime()}`,
        `participant.pendingWarning.day1:7:1:${row.pendingSince.getTime()}`,
    ]);
});
