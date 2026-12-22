/**
 * @jest-environment node
 */
import { GET } from '../route';
import prisma from '@/lib/prisma';
import { resolveHouseholdRecipients } from '@/lib/emailRecipients';
import { emailListDecision, enqueueToEach } from '@/lib/emailOutbox';
import { REGISTRY, type TemplateKey } from '@/lib/email-templates/registry';
import { renderTemplate, withDefaults } from '@/lib/email-templates/tokens';

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        programParticipant: { findMany: jest.fn() },
        emailOutbox: { findFirst: jest.fn() },
        cronRunLog: { create: jest.fn(), deleteMany: jest.fn(), findFirst: jest.fn() },
        $transaction: jest.fn(),
    },
}));
jest.mock('@/lib/emailRecipients', () => ({ resolveHouseholdRecipients: jest.fn() }));
jest.mock('@/lib/emailOutbox', () => ({ retryDueEmails: jest.fn().mockResolvedValue(0), deliverOutbox: jest.fn(), emailListDecision: jest.fn(), enqueueToEach: jest.fn() }));
jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));

const SECRET = 'cron-secret-under-test';
const LEAD = [{ email: 'lead@example.com', settings: null }];

const pending = (personId: number, pendingSince: string, phase = 'OPEN') => ({
    programId: 7,
    personId,
    pendingSince: new Date(pendingSince),
    person: { name: `Kid ${personId}`, householdId: personId },
    program: { name: 'Robotics', phase },
});

/** Keys written to the outbox, and the runs on record, as the route reads them back. */
let written: string[];
let runs: { startedAt: Date }[];
const recordRun = jest.fn();

beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] });
    process.env.CRON_SECRET = SECRET;
    written = [];
    runs = [];
    (resolveHouseholdRecipients as jest.Mock).mockReset().mockResolvedValue(LEAD);
    (enqueueToEach as jest.Mock).mockImplementation(async (...args: unknown[]) => {
        written.push(String(args[5]));
        return [written.length];
    });
    recordRun.mockImplementation(async ({ data }: { data: { startedAt: Date; success: boolean } }) => {
        if (data.success) runs.push(data);
        return data;
    });
    (prisma.cronRunLog.create as jest.Mock).mockImplementation(recordRun);
    (prisma.cronRunLog.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
    (prisma.cronRunLog.findFirst as jest.Mock).mockImplementation(async () => runs.at(-1) ?? null);
    (prisma.emailOutbox.findFirst as jest.Mock).mockImplementation(async ({ where }: { where: { OR: [{ idempotencyKey: { startsWith: string } }] } }) => {
        const prefix = where.OR[0].idempotencyKey.startsWith;
        return written.some((key) => `${key}:`.startsWith(prefix)) ? { id: 1 } : null;
    });
    (prisma.$transaction as jest.Mock).mockImplementation(async (work: (tx: typeof prisma) => Promise<unknown>) => work(prisma));
});
afterEach(() => jest.useRealTimers());

const place = (row: ReturnType<typeof pending>) => { (prisma.programParticipant.findMany as jest.Mock).mockResolvedValue([row]); };

/** Runs the job at `at` and returns the days of the warnings it wrote. */
async function runAt(at: string): Promise<string[]> {
    jest.setSystemTime(new Date(at));
    const before = written.length;
    const res = await GET(new Request('http://localhost/api/cron/pending-participants', { headers: { authorization: `Bearer ${SECRET}` } }));
    expect(res.status).toBe(200);
    return written.slice(before).map((key) => key.split(':')[0].replace('participant.pendingWarning.', ''));
}

/** The subject the last warning written renders to, with the Board's `override` when it has one. */
function lastSubject(override?: { subject: string; body: string }): string {
    const [, , key, ctx] = (enqueueToEach as jest.Mock).mock.lastCall as [unknown, unknown, TemplateKey, Record<string, string>];
    const copy = withDefaults(REGISTRY[key], override);
    return renderTemplate(copy.subject, copy.body, ctx, REGISTRY[key].allowedTokens).subject;
}

/** The digests' "approaching deadline" lines, one entry per digest sent. */
const approaching = () => (emailListDecision as jest.Mock).mock.calls.map((call) => call[2].approachingList);

it("counts a warning that could not be written in the run's `failed`, and the next run sends it", async () => {
    (prisma.programParticipant.findMany as jest.Mock).mockResolvedValue([pending(1, '2026-10-01T10:00:00Z'), pending(2, '2026-10-01T10:00:00Z')]);
    (resolveHouseholdRecipients as jest.Mock).mockRejectedValueOnce(new Error('db down'));

    expect(await runAt('2026-10-02T11:00:00Z')).toEqual(['day1']);
    expect(recordRun.mock.calls[0][0].data).toMatchObject({ job: 'pending-participants', success: true, error: '1 item(s) failed' });
    expect(await runAt('2026-10-03T11:00:00Z')).toEqual(['day1']);
    expect(written.map((key) => key.split(':')[2])).toEqual(['2', '1']);
});

it('keys each warning by its enrollment, day and pending start', async () => {
    place(pending(1, '2026-10-01T10:00:00Z'));
    await runAt('2026-10-02T11:00:00Z');
    expect(written).toEqual([`participant.pendingWarning.day1:7:1:${Date.parse('2026-10-01T10:00:00Z')}`]);
});

it('sends days 1, 3 and 6 once each on a daily run, and lists the place in one digest before it is overdue', async () => {
    place(pending(1, '2026-10-01T10:00:00Z'));
    const sent: string[][] = [];
    for (let day = 1; day <= 7; day++) sent.push(await runAt(`2026-10-0${day}T11:00:00Z`));
    expect(sent).toEqual([[], ['day1'], [], ['day3'], [], [], ['day6']]);
    expect(approaching()).toEqual(['Kid 1 — Robotics (day 3)']);
});

it('sends the missed day-3 warning and digest line the night after a skipped run, and repeats neither', async () => {
    place(pending(1, '2026-10-01T10:00:00Z'));
    await runAt('2026-10-02T11:00:00Z');
    await runAt('2026-10-03T11:00:00Z');
    // No run on 4 October, day 3.
    expect(await runAt('2026-10-05T11:00:00Z')).toEqual(['day3']);
    expect(approaching()).toEqual(['Kid 1 — Robotics (day 4)']);
    expect(await runAt('2026-10-06T11:00:00Z')).toEqual([]);
    expect(approaching()).toHaveLength(1);
});

it('sends the day-3 warning when a 25-hour gap jumps over day 3', async () => {
    // 06:00 in Chicago is 11:00Z until 1 November 2026, then 12:00Z.
    place(pending(1, '2026-10-28T11:30:00Z'));
    expect(await runAt('2026-10-30T11:00:00Z')).toEqual(['day1']);
    expect(await runAt('2026-10-31T11:00:00Z')).toEqual([]);
    expect(await runAt('2026-11-01T12:00:00Z')).toEqual(['day3']);
    expect(await runAt('2026-11-02T12:00:00Z')).toEqual([]);
    expect(approaching()).toEqual(['Kid 1 — Robotics (day 4)']);
});

it.each([
    [3, '2026-10-04T11:00:00Z', 4],
    [4, '2026-10-05T11:00:00Z', 3],
    [5, '2026-10-06T11:00:00Z', 2],
])('says how many days are left when the day-3 warning goes out at %i full days', async (_fullDays, at, daysLeft) => {
    place(pending(1, '2026-10-01T10:00:00Z'));
    expect(await runAt(at)).toEqual(['day3']);
    expect(lastSubject()).toBe(`Please pay for Robotics within ${daysLeft} days`);
});

it('renders a Board override of the day-3 warning that does not use the days left', async () => {
    place(pending(1, '2026-10-01T10:00:00Z'));
    await runAt('2026-10-05T11:00:00Z');
    expect(lastSubject({ subject: 'Payment due for {{programName}}', body: '' })).toBe('Payment due for Robotics');
});

it('sends only the latest warning when several were missed', async () => {
    place(pending(1, '2026-10-01T10:00:00Z'));
    expect(await runAt('2026-10-07T11:00:00Z')).toEqual(['day6']);
    expect(await runAt('2026-10-07T12:00:00Z')).toEqual([]);
});

it('sends an ended program\'s family nothing', async () => {
    place(pending(1, '2026-10-01T10:00:00Z', 'FINISHED'));
    expect(await runAt('2026-10-05T11:00:00Z')).toEqual([]);
    expect(approaching()).toEqual([]);
});
