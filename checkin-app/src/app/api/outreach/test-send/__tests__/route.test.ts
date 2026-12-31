/**
 * @jest-environment node
 */
import { POST } from '../route';
import { sendTemplateTest } from '@/lib/email-templates/send';

jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (req: Request, auth: unknown) => unknown) =>
        (req: Request) => handler(req, { type: 'session', user: { id: 4, email: 'board@example.com' } }),
}));
jest.mock('@/lib/email-templates/send', () => ({ sendTemplateTest: jest.fn(async () => true) }));
jest.mock('@/lib/outreach/render', () => ({
    ...jest.requireActual('@/lib/outreach/render'),
    resolveBoundary: jest.fn(async () => new Date(Date.UTC(2027, 7, 1))),
}));

const testSend = (body: unknown) =>
    (POST as unknown as (req: Request) => Promise<Response>)(
        new Request('http://localhost/api/outreach/test-send', { method: 'POST', body: JSON.stringify(body) }),
    );

beforeEach(() => jest.clearAllMocks());

describe('POST /api/outreach/test-send: the length limit', () => {
    it('sends a subject and a body of exactly 5,000 characters', async () => {
        const draft = { subject: 's'.repeat(5000), body: 'b'.repeat(5000) };
        expect((await testSend({ emailType: 'reminder', ...draft })).status).toBe(200);
        expect(sendTemplateTest).toHaveBeenCalledWith('outreach.reminder', 'board@example.com', draft, expect.anything());
    });

    it.each(['subject', 'body'])('refuses a %s of 5,001 characters without sending', async (field) => {
        const res = await testSend({ subject: 'Hi', body: 'Hi', [field]: 'x'.repeat(5001) });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(`${field} must be 5000 characters or fewer`);
        expect(sendTemplateTest).not.toHaveBeenCalled();
    });
});

describe('POST /api/outreach/test-send: the body shape', () => {
    it.each(['subject', 'body'])('refuses a number as %s without sending', async (field) => {
        const res = await testSend({ subject: 'Hi', body: 'Hi', [field]: 5 });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(`${field} must be a string`);
        expect(sendTemplateTest).not.toHaveBeenCalled();
    });

    it('refuses a JSON body of null without sending', async () => {
        expect((await testSend(null)).status).toBe(400);
        expect(sendTemplateTest).not.toHaveBeenCalled();
    });
});
