/**
 * @jest-environment node
 *
 * GET /api/cron/lifecycle-reconcile: the cron secret gates it, and heals that failed are on the job history.
 */
import prisma from '@/lib/prisma';
import { runLifecycleReconcile } from '@/lib/lifecycleDrift';
import { GET } from '../route';

jest.mock('@/lib/emailOutbox', () => ({ retryDueEmails: jest.fn().mockResolvedValue(0) }));
jest.mock('@/lib/lifecycleDrift', () => ({ runLifecycleReconcile: jest.fn() }));

const SECRET = 'lifecycle-cron-secret-under-test';
const summary = {
    scanned: 40, violations: 3, gateItems: 0, listed: 1, healed: 1, trackHealed: {}, signingHealed: {}, paymentHealed: {},
    refundRowsRecorded: 0, newViolations: 2, failed: 2,
};
const get = (secret: string) =>
    GET(new Request('http://localhost/api/cron/lifecycle-reconcile', { headers: { authorization: `Bearer ${secret}` } }));

describe('GET /api/cron/lifecycle-reconcile', () => {
    const prev = process.env.CRON_SECRET;
    let create: jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.CRON_SECRET = SECRET;
        create = jest.fn().mockResolvedValue({});
        prisma.cronRunLog.create = create;
        prisma.cronRunLog.deleteMany = jest.fn().mockResolvedValue({ count: 0 });
        (runLifecycleReconcile as jest.Mock).mockResolvedValue(summary);
    });

    afterAll(() => {
        if (prev === undefined) delete process.env.CRON_SECRET;
        else process.env.CRON_SECRET = prev;
    });

    it('answers with what the run found and records its failed heals', async () => {
        const res = await get(SECRET);

        expect(await res.json()).toEqual({ success: true, ...summary });
        expect(create.mock.calls[0][0].data).toMatchObject({ job: 'lifecycle-reconcile', success: true, error: '2 item(s) failed' });
    });

    it('changes nothing for a wrong secret', async () => {
        expect((await get('wrong')).status).toBe(401);
        expect(runLifecycleReconcile).not.toHaveBeenCalled();
    });
});
