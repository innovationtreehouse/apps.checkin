/**
 * @jest-environment node
 *
 * A webhook with no secret configured answers 500 and writes one Link Status row a day per
 * provider, however many callers hit it.
 */
import { NextResponse } from 'next/server';
import { logIntegrationError } from '../logger';
import { withWebhook, type WebhookVerify } from '../webhookAuth';

jest.mock('../logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    logIntegrationError: jest.fn(),
}));
const mockLog = jest.mocked(logIntegrationError);

const DAY_MS = 24 * 60 * 60 * 1000;
const START = Date.UTC(2030, 0, 1);

const unconfigured: WebhookVerify = () => ({ ok: false, status: 500, error: 'Configuration Error' });
const hook = (provider: string, verify: WebhookVerify) => withWebhook({ provider, verify }, async () => NextResponse.json({ ok: true }));

const delivery = (ip = '10.0.0.1') =>
    new Request('http://localhost/api/webhooks/test?q=Pat', {
        method: 'POST',
        headers: { 'x-forwarded-for': ip, 'x-signature': 'sent-signature' },
        body: JSON.stringify({ donor: 'Pat Example' }),
    });

let now: jest.SpyInstance;
beforeEach(() => {
    mockLog.mockClear();
    now = jest.spyOn(Date, 'now').mockReturnValue(START);
});
afterEach(() => now.mockRestore());

describe('withWebhook with no secret configured', () => {
    it('keeps its 500 and logs the provider, with nothing from the request', async () => {
        const res = await hook('row', unconfigured)(delivery());

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'Configuration Error' });
        expect(mockLog.mock.calls).toEqual([
            ['row-webhook', 'Webhook refused: its signing secret is not configured', { operation: 'POST /api/webhooks/row' }],
        ]);
    });

    it('logs once a day, whatever address the calls come from', async () => {
        const post = hook('flood', unconfigured);
        for (let i = 1; i <= 20; i++) expect((await post(delivery(`10.0.1.${i}`))).status).toBe(500);
        expect(mockLog).toHaveBeenCalledTimes(1);

        now.mockReturnValue(START + DAY_MS);
        await post(delivery());
        expect(mockLog).toHaveBeenCalledTimes(2);
    });

    it("keeps one provider's row from hiding another's", async () => {
        await hook('first', unconfigured)(delivery());
        await hook('second', unconfigured)(delivery());
        expect(mockLog.mock.calls.map(([source]) => source)).toEqual(['first-webhook', 'second-webhook']);
    });

    it('logs nothing for a bad signature', async () => {
        const res = await hook('signed', () => ({ ok: false, status: 401, error: 'Invalid signature' }))(delivery());
        expect(res.status).toBe(401);
        expect(mockLog).not.toHaveBeenCalled();
    });
});
