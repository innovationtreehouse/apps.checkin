/**
 * @jest-environment node
 */
/**
 * POST /api/webhooks/zoho: a completed signing that names no known application marks
 * nothing signed. The signing itself is covered by membershipExternalAPI.integration.test.ts.
 */
import { POST } from '../route';
import { findProcessByEnvelope, markContractSigned, raiseDeniedClosedSignature } from '@/lib/membership/external';

jest.mock('@/lib/membership/external', () => ({
    findProcessByEnvelope: jest.fn(),
    markContractSigned: jest.fn(),
    raiseDeniedClosedSignature: jest.fn(),
}));
jest.mock('@/lib/logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    logIntegrationError: jest.fn(),
}));

const SECRET = 'zoho-route-test-secret';
const saved = process.env.ZOHO_WEBHOOK_SECRET;
const signed = (body: unknown) => POST(new Request('http://localhost/api/webhooks/zoho', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-zoho-webhook-token': SECRET, 'x-forwarded-for': '10.99.97.1' },
    body: JSON.stringify(body),
}));

beforeAll(() => {
    process.env.ZOHO_WEBHOOK_SECRET = SECRET;
});
afterAll(() => {
    if (saved === undefined) delete process.env.ZOHO_WEBHOOK_SECRET;
    else process.env.ZOHO_WEBHOOK_SECRET = saved;
});
beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(findProcessByEnvelope).mockResolvedValue(null);
    jest.mocked(raiseDeniedClosedSignature).mockResolvedValue(false);
});

it('refuses a completed event with no request id', async () => {
    const res = await signed({ requests: { request_status: 'completed' } });
    expect(res.status).toBe(400);
    expect(findProcessByEnvelope).not.toHaveBeenCalled();
    expect(markContractSigned).not.toHaveBeenCalled();
});

it('acknowledges an unknown request so Zoho stops retrying, and marks nothing signed', async () => {
    const res = await signed({ requests: { request_id: 'unknown-1', request_status: 'completed' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ignored: 'unknown request' });
    expect(markContractSigned).not.toHaveBeenCalled();
});

it("hands a denied household's signature to the board and marks nothing signed", async () => {
    jest.mocked(raiseDeniedClosedSignature).mockResolvedValue(true);
    const res = await signed({ requests: { request_id: 'denied-1', request_status: 'completed' } });
    expect(await res.json()).toEqual({ ok: true, ignored: 'denied household' });
    expect(raiseDeniedClosedSignature).toHaveBeenCalledWith('denied-1');
    expect(markContractSigned).not.toHaveBeenCalled();
});
