let mockDevToolsActive = false;
const mockCapture = jest.fn();
const mockLogIntegrationError = jest.fn();
let mockIdentity: { from: string | null; replyTo?: string[] } = { from: 'test@test.com' };

jest.mock('resend');
jest.mock('../config.ts', () => ({
    config: {
        resendApiKey: () => null,
        emailFrom: () => 'test@test.com',
        devToolsActive: () => mockDevToolsActive,
    },
}));
jest.mock('../dev/sentMail', () => ({
    captureSentEmail: (...args: unknown[]) => mockCapture(...args),
}));
jest.mock('../emailIdentity', () => ({
    getEmailSenderIdentity: () => Promise.resolve(mockIdentity),
}));
jest.mock('../logger', () => ({
    logIntegrationError: (...args: unknown[]) => mockLogIntegrationError(...args),
}));
const mockFindFlagged = jest.fn().mockResolvedValue(null);
jest.mock('../prisma', () => ({
    __esModule: true,
    default: { person: { findFirst: (...args: unknown[]) => mockFindFlagged(...args) } },
}));

import { sendEmail } from '../email';
import { deliverEmail, isReservedTestAddress } from '../emailTransport';
import { createSendGate, maskRecipient, runPaced } from '../email';

// process.env.NODE_ENV is typed read-only; tests need to vary it at runtime
const setNodeEnv = (value: string | undefined) => {
    Object.defineProperty(process.env, 'NODE_ENV', { value, configurable: true });
};

describe('a flagged address', () => {
    beforeEach(() => {
        mockDevToolsActive = true;
        mockCapture.mockReset().mockResolvedValue(true);
        mockLogIntegrationError.mockReset();
        mockFindFlagged.mockReset();
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
    });

    afterEach(() => {
        mockFindFlagged.mockReset().mockResolvedValue(null);
        jest.restoreAllMocks();
    });

    it('is not sent to, and is not logged as a failure', async () => {
        mockFindFlagged.mockResolvedValue({ id: 3 });

        const delivery = await deliverEmail(' Gone@Example.org ', 'Checked in', '<p>hi</p>');

        expect(delivery.outcome).toBe('undeliverable');
        expect(mockFindFlagged).toHaveBeenCalledWith({ where: { email: { in: ['gone@example.org'] }, emailUndeliverableAt: { not: null } }, select: { id: true } });
        expect(mockCapture).not.toHaveBeenCalled();
        expect(mockLogIntegrationError).not.toHaveBeenCalled();
    });

    it('sends anyway when the flag cannot be read', async () => {
        mockFindFlagged.mockRejectedValue(new Error('db down'));
        jest.spyOn(console, 'error').mockImplementation(() => undefined);

        expect((await deliverEmail('jane@example.org', 'Checked in', '<p>hi</p>')).outcome).toBe('sent');
        expect(mockCapture).toHaveBeenCalled();
    });

    describe('after the Board corrects it', () => {
        const flagged = new Set(['gone@example.org']);
        beforeEach(() => {
            mockFindFlagged.mockImplementation(async ({ where }: { where: { email: { in: string[] } } }) =>
                where.email.in.some((a) => flagged.has(a)) ? { id: 3 } : null);
        });

        it('sends to the corrected address', async () => {
            expect((await deliverEmail('new@example.org', 'Checked in', '<p>hi</p>')).outcome).toBe('sent');
            expect(mockCapture).toHaveBeenCalledWith(expect.anything(), 'new@example.org', 'Checked in', '<p>hi</p>');
        });

        it('still holds the old address while it stays flagged', async () => {
            expect((await deliverEmail('gone@example.org', 'Checked in', '<p>hi</p>')).outcome).toBe('undeliverable');
            expect(mockCapture).not.toHaveBeenCalled();
        });
    });
});

describe('isReservedTestAddress', () => {
    it.each(['a@example.com', ' A@Mail.Example.ORG ', 'a@example.net', 'a@org.test', 'a@deleted.invalid', 'a@host.localhost', 'a@site.example'])(
        'is true for %s', (address) => expect(isReservedTestAddress(address)).toBe(true));

    it.each(['a@gmail.com', 'a@notexample.com', 'a@example.co', 'a@testing.org'])(
        'is false for %s', (address) => expect(isReservedTestAddress(address)).toBe(false));
});

describe('maskRecipient', () => {
    it('keeps the first character and domain of each address', () => {
        expect(maskRecipient('jane@example.org')).toBe('j***@example.org');
        expect(maskRecipient('a@x.test, bob@y.test')).toBe('a***@x.test, b***@y.test');
        expect(maskRecipient('not-an-address')).toBe('***');
    });
});

describe('sendEmail no-key logging + capture', () => {
    let originalConsoleLog: (...data: unknown[]) => void;
    let originalEnv: string | undefined;

    beforeEach(() => {
        originalConsoleLog = console.log;
        console.log = jest.fn();
        originalEnv = process.env.NODE_ENV;
        mockDevToolsActive = false;
        mockCapture.mockReset();
        mockLogIntegrationError.mockReset();
        mockIdentity = { from: 'test@test.com' };
    });

    afterEach(() => {
        console.log = originalConsoleLog;
        setNodeEnv(originalEnv);
    });

    it('logs the To/Subject line but never the body (no body logging in any env)', async () => {
        setNodeEnv('development');
        mockDevToolsActive = true;
        mockCapture.mockResolvedValue(true);
        const html = 'Sensitive body <a href="reset">Link</a>';

        await sendEmail('test@test.com', 'Test Subject', html);

        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('[Email (no RESEND_API_KEY)]'));
        expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining(html));
    });

    it('logs the recipient masked', async () => {
        mockDevToolsActive = true;
        mockCapture.mockResolvedValue(true);

        await sendEmail('jane@example.org', 'Test Subject', '<p>hi</p>');

        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('To: j***@example.org'));
        expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('jane@example.org'));
    });

    it('sends a subject with a newline as one line', async () => {
        mockDevToolsActive = true;
        mockCapture.mockResolvedValue(true);

        await sendEmail('to@test.com', ' Line one\r\nBcc: x@test.com\t ', '<p>hi</p>');

        expect(mockCapture).toHaveBeenCalledWith('test@test.com', 'to@test.com', 'Line one Bcc: x@test.com', '<p>hi</p>');
    });

    it('captures and returns true on a dev instance (gating callers get the happy-path)', async () => {
        setNodeEnv('development');
        mockDevToolsActive = true;
        mockCapture.mockResolvedValue(true);
        const html = '<p>Confirm <a href="/x">here</a></p>';

        const result = await sendEmail('to@test.com', 'Subj', html);

        expect(result).toBe(true);
        expect(mockCapture).toHaveBeenCalledWith('test@test.com', 'to@test.com', 'Subj', html);
    });

    it('returns false when the dev capture itself fails (does not mask a broken dev DB)', async () => {
        setNodeEnv('development');
        mockDevToolsActive = true;
        mockCapture.mockResolvedValue(false);

        const result = await sendEmail('to@test.com', 'Subj', '<p>hi</p>');

        expect(result).toBe(false);
    });

    it('captures on a dev instance even under a production BUILD (cloud-dev runs the prod image)', async () => {
        // A NODE_ENV fuse would make capture (and /dev/sent-mail) dead on cloud-dev,
        // whose container sets NODE_ENV=production exactly like prod's.
        setNodeEnv('production');
        mockDevToolsActive = true;
        mockCapture.mockResolvedValue(true);

        const result = await sendEmail('to@test.com', 'Subj', '<p>hi</p>');

        expect(result).toBe(true);
        expect(mockCapture).toHaveBeenCalled();
    });

    it('does NOT capture and returns false when not a dev instance', async () => {
        setNodeEnv('test');
        mockDevToolsActive = false;

        const result = await sendEmail('to@test.com', 'Subj', '<p>hi</p>');

        expect(result).toBe(false);
        expect(mockCapture).not.toHaveBeenCalled();
    });

    it('still captures on a dev instance when no From is configured either', async () => {
        // The no-key path runs first, so a dev box with neither an API key nor a
        // sender still captures.
        mockDevToolsActive = true;
        mockIdentity = { from: null };
        mockCapture.mockResolvedValue(true);

        const result = await sendEmail('to@test.com', 'Subj', '<p>hi</p>');

        expect(result).toBe(true);
        expect(mockCapture).toHaveBeenCalledWith('(no From configured)', 'to@test.com', 'Subj', '<p>hi</p>');
        expect(mockLogIntegrationError).not.toHaveBeenCalled();
    });
});

// The describe above mocks resendApiKey to null, so `resend` is null and only the
// no-key branch runs. These tests give email.ts a configured key (so `resend`
// is a real client) and exercise the two send-failure paths, which the suite above
// can't reach: Resend returning `{ error }`, and Resend throwing. Both must → false.
describe('sendEmail send-failure contract (Resend configured)', () => {
    const sendMock = jest.fn();
    let doMockIdentity: { from: string | null; replyTo?: string[] } = { from: 'test@test.com' };
    let doMockDevToolsActive = false;
    const logIntegrationErrorMock = jest.fn();
    let errorSpy: jest.SpyInstance;
    let logSpy: jest.SpyInstance;

    beforeEach(() => {
        // Fake timers keep the send gate's waits out of real time.
        jest.useFakeTimers();
        jest.resetModules();
        sendMock.mockReset();
        doMockIdentity = { from: 'test@test.com' };
        doMockDevToolsActive = false;
        logIntegrationErrorMock.mockReset();
        // Re-mock the module's deps for the fresh module instance loaded below.
        jest.doMock('../config.ts', () => ({
            config: {
                resendApiKey: () => 'test-key',
                emailFrom: () => 'test@test.com',
                isDevInstance: () => false,
                devToolsActive: () => doMockDevToolsActive,
            },
        }));
        jest.doMock('../dev/sentMail', () => ({ captureSentEmail: jest.fn() }));
        jest.doMock('../emailIdentity', () => ({ getEmailSenderIdentity: () => Promise.resolve(doMockIdentity) }));
        jest.doMock('resend', () => ({
            Resend: jest.fn().mockImplementation(() => ({ emails: { send: sendMock } })),
        }));
        // Mocked (not the real DB-writing logger) — this file is a unit test, no DB.
        jest.doMock('../logger', () => ({ logIntegrationError: logIntegrationErrorMock }));
        // Silence the expected error logging from the failure paths.
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.useRealTimers();
        errorSpy.mockRestore();
        logSpy.mockRestore();
        jest.dontMock('../config.ts');
        jest.dontMock('../dev/sentMail');
        jest.dontMock('../emailIdentity');
        jest.dontMock('resend');
        jest.dontMock('../logger');
    });

    it('returns false when Resend responds with an { error }', async () => {
        sendMock.mockResolvedValue({ data: null, error: { name: 'validation_error', message: 'bad recipient' } });
        // Require AFTER doMock so the fresh module captures a non-null `resend`.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { sendEmail: send } = require('../email');

        const result = await send('test@test.com', 'Subject', '<p>hi</p>');
        expect(result).toBe(false);
        expect(sendMock).toHaveBeenCalledTimes(1);
    });

    it('returns false when the Resend call throws', async () => {
        sendMock.mockRejectedValue(new Error('network down'));
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { sendEmail: send } = require('../email');

        const result = await send('test@test.com', 'Subject', '<p>hi</p>');
        expect(result).toBe(false);
        expect(sendMock).toHaveBeenCalledTimes(1);
    });

    it('passes the resolved From and, when set, a single Reply-To through to Resend', async () => {
        doMockIdentity = { from: 'Org <no-reply@org.test>', replyTo: ['board@org.test'] };
        sendMock.mockResolvedValue({ data: { id: '1' }, error: null });
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { sendEmail: send } = require('../email');

        const result = await send('to@org.test', 'Subject', '<p>hi</p>');
        expect(result).toBe(true);
        expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
            from: 'Org <no-reply@org.test>',
            replyTo: ['board@org.test'],
        }));
    });

    it('passes multiple Reply-To addresses through to Resend as an array, verbatim', async () => {
        doMockIdentity = { from: 'Org <no-reply@org.test>', replyTo: ['info@org.test', 'ops@org.test'] };
        sendMock.mockResolvedValue({ data: { id: '1' }, error: null });
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { sendEmail: send } = require('../email');

        const result = await send('to@org.test', 'Subject', '<p>hi</p>');
        expect(result).toBe(true);
        expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
            replyTo: ['info@org.test', 'ops@org.test'],
        }));
    });

    it("lets the message's own Reply-To header win, and sends only that one", async () => {
        doMockIdentity = { from: 'Org <no-reply@org.test>', replyTo: ['board@org.test'] };
        sendMock.mockResolvedValue({ data: { id: '1' }, error: null });
        const { sendEmail: send } = await import('../email');

        await send('to@org.test', 'Subject', '<p>hi</p>', { 'Reply-To': 'finance@org.test', 'Auto-Submitted': 'auto-generated' });
        const message = sendMock.mock.calls[0][0];
        expect(message.replyTo).toBe('finance@org.test');
        expect(message.headers).toEqual({ 'Auto-Submitted': 'auto-generated' });
    });

    it('omits Reply-To and headers unless they are set', async () => {
        doMockIdentity = { from: 'test@test.com' };
        sendMock.mockResolvedValue({ data: { id: '1' }, error: null });
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { sendEmail: send } = require('../email');

        await send('to@test.com', 'Subject', '<p>hi</p>');
        expect(sendMock).toHaveBeenCalledTimes(1);
        expect(sendMock.mock.calls[0][0]).not.toHaveProperty('replyTo');
        expect(sendMock.mock.calls[0][0]).not.toHaveProperty('headers');

        const second = send('to@test.com', 'Subject', '<p>hi</p>', { 'Auto-Submitted': 'auto-replied' });
        await jest.advanceTimersByTimeAsync(500);
        await second;
        expect(sendMock.mock.calls[1][0]).toMatchObject({ headers: { 'Auto-Submitted': 'auto-replied' } });
    });

    it('refuses to call Resend and returns false when neither source configures a From', async () => {
        doMockIdentity = { from: null };
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { sendEmail: send } = require('../email');

        const result = await send('to@org.test', 'Subject', '<p>hi</p>');

        expect(result).toBe(false);
        expect(sendMock).not.toHaveBeenCalled();
    });

    it('logs the missing sender as an integration error (to+subject, no body)', async () => {
        doMockIdentity = { from: null };
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { sendEmail: send } = require('../email');
        const html = 'Sensitive body <a href="reset">Link</a>';

        await send('to@org.test', 'Subject', html);

        expect(logIntegrationErrorMock).toHaveBeenCalledTimes(1);
        const [source, error, context] = logIntegrationErrorMock.mock.calls[0];
        expect(source).toBe('email');
        expect(String(error)).toContain('No From address configured');
        expect(context).toEqual({ to: 't***@org.test', subject: 'Subject' });
        expect(JSON.stringify(context)).not.toContain(html);
    });

    it('sends normally once a From is configured (the board override reaches Resend)', async () => {
        doMockIdentity = { from: 'Org <no-reply@org.test>' };
        sendMock.mockResolvedValue({ data: { id: '1' }, error: null });
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { sendEmail: send } = require('../email');

        const result = await send('to@org.test', 'Subject', '<p>hi</p>');

        expect(result).toBe(true);
        expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ from: 'Org <no-reply@org.test>' }));
        expect(logIntegrationErrorMock).not.toHaveBeenCalled();
    });

    it('captures, and never sends, dev mail with any recipient at a reserved test domain', async () => {
        doMockDevToolsActive = true;
        jest.doMock('../dev/sentMail', () => ({ captureSentEmail: jest.fn().mockResolvedValue(true) }));
        const { deliverEmail: deliver } = await import('../emailTransport');

        const delivery = await deliver('real@org.com, fiona.brennan@example.com', 'Subject', '<p>hi</p>');

        expect(delivery).toEqual({ outcome: 'sent', messageId: null });
        expect(sendMock).not.toHaveBeenCalled();
    });

    it('sends dev mail to a real domain through Resend', async () => {
        doMockDevToolsActive = true;
        sendMock.mockResolvedValue({ data: { id: '1' }, error: null });
        const { deliverEmail: deliver } = await import('../emailTransport');

        expect((await deliver('real@org.com', 'Subject', '<p>hi</p>')).outcome).toBe('sent');
        expect(sendMock).toHaveBeenCalledTimes(1);
    });

    it('sends prod mail to a reserved test domain through Resend', async () => {
        sendMock.mockResolvedValue({ data: { id: '1' }, error: null });
        const { deliverEmail: deliver } = await import('../emailTransport');

        expect((await deliver('fiona.brennan@example.com', 'Subject', '<p>hi</p>')).outcome).toBe('sent');
        expect(sendMock).toHaveBeenCalledTimes(1);
    });

    it('persists an IntegrationErrorLog (to+subject, no body) when Resend responds with an { error }', async () => {
        sendMock.mockResolvedValue({ data: null, error: { name: 'validation_error', message: 'bad recipient' } });
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { sendEmail: send } = require('../email');
        const html = 'Sensitive body <a href="reset">Link</a>';

        await send('bounced@test.com', 'Subject', html);

        expect(logIntegrationErrorMock).toHaveBeenCalledTimes(1);
        const [source, error, context] = logIntegrationErrorMock.mock.calls[0];
        expect(source).toBe('email');
        expect(String(error)).toContain('bad recipient');
        expect(context).toEqual({ to: 'b***@test.com', subject: 'Subject' });
        expect(JSON.stringify(context)).not.toContain(html);
    });

    it('persists an IntegrationErrorLog when the Resend call throws', async () => {
        sendMock.mockRejectedValue(new Error('network down'));
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { sendEmail: send } = require('../email');
        const html = '<p>Another sensitive body</p>';

        await send('bounced@test.com', 'Subject', html);

        expect(logIntegrationErrorMock).toHaveBeenCalledTimes(1);
        const [source, error, context] = logIntegrationErrorMock.mock.calls[0];
        expect(source).toBe('email');
        expect((error as Error).message).toBe('network down');
        expect(context).toEqual({ to: 'b***@test.com', subject: 'Subject' });
        expect(JSON.stringify(context)).not.toContain(html);
    });

    it('starts concurrent sends to Resend at most 2 per second, in call order', async () => {
        const startedAt: number[] = [];
        sendMock.mockImplementation(async () => {
            startedAt.push(Date.now());
            return { data: { id: '1' }, error: null };
        });
        const { sendEmail: send } = await import('../email');
        const t0 = Date.now();

        const all = Promise.all([0, 1, 2, 3].map((i) => send(`to${i}@test.com`, 'Subject', '<p>hi</p>')));
        await jest.advanceTimersByTimeAsync(0);
        expect(sendMock).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(1500);
        expect(await all).toEqual([true, true, true, true]);
        expect(startedAt.map((t) => t - t0)).toEqual([0, 500, 1000, 1500]);
        expect(sendMock.mock.calls.map((c) => c[0].to)).toEqual(['to0@test.com', 'to1@test.com', 'to2@test.com', 'to3@test.com']);
    });

    it('retries once, a second later, when Resend rejects a send for rate limiting', async () => {
        const startedAt: number[] = [];
        sendMock
            .mockImplementationOnce(async () => {
                startedAt.push(Date.now());
                return { data: null, error: { name: 'rate_limit_exceeded', message: 'Too many requests' } };
            })
            .mockImplementationOnce(async () => {
                startedAt.push(Date.now());
                return { data: { id: '1' }, error: null };
            });
        const { sendEmail: send } = await import('../email');
        const t0 = Date.now();

        const result = send('to@test.com', 'Subject', '<p>hi</p>');
        await jest.advanceTimersByTimeAsync(1000);

        expect(await result).toBe(true);
        expect(startedAt.map((t) => t - t0)).toEqual([0, 1000]);
        expect(sendMock.mock.calls[1][0]).toEqual(sendMock.mock.calls[0][0]);
        expect(logIntegrationErrorMock).not.toHaveBeenCalled();
    });

    it('returns false and logs once when the retry is rate-limited too', async () => {
        sendMock.mockResolvedValue({ data: null, error: { name: 'rate_limit_exceeded', message: 'Too many requests' } });
        const { sendEmail: send } = await import('../email');

        const result = send('to@test.com', 'Subject', '<p>hi</p>');
        await jest.advanceTimersByTimeAsync(1000);

        expect(await result).toBe(false);
        expect(sendMock).toHaveBeenCalledTimes(2);
        expect(logIntegrationErrorMock).toHaveBeenCalledTimes(1);
        expect(String(logIntegrationErrorMock.mock.calls[0][1])).toContain('Too many requests');
    });

    it.each([
        ['no answer', { name: 'application_error', statusCode: null, message: 'Unable to fetch data.' }, true],
        ['a 5xx', { name: 'internal_server_error', statusCode: 500, message: 'Internal server error' }, true],
        ['a daily quota', { name: 'daily_quota_exceeded', statusCode: 429, message: 'Daily quota' }, true],
        ['a 4xx refusal', { name: 'validation_error', statusCode: 422, message: 'Invalid `to` field' }, false],
    ])('reads %s from Resend as transient: %s', async (_label, error, transient) => {
        sendMock.mockResolvedValue({ data: null, error });
        const { deliverEmail } = await import('../emailTransport');

        const delivery = deliverEmail('to@test.com', 'Subject', '<p>hi</p>');
        await jest.advanceTimersByTimeAsync(1000);

        const result = await delivery;
        expect(result.outcome).toBe('failed');
        expect(result.outcome === 'failed' && result.transient === true).toBe(transient);
    });

    it('answers body_mismatch when Resend says the idempotency key was used for a different email', async () => {
        sendMock.mockResolvedValue({ data: null, error: { name: 'invalid_idempotent_request', statusCode: 409, message: 'Key reused' } });
        const { deliverEmail } = await import('../emailTransport');
        expect(await deliverEmail('to@test.com', 'Subject', '<p>hi</p>', { idempotencyKey: 'k1' })).toEqual({ outcome: 'body_mismatch', reason: 'Key reused' });
    });

    it('reads a send that throws as not transient', async () => {
        sendMock.mockRejectedValue(new Error('boom'));
        const { deliverEmail } = await import('../emailTransport');
        expect(await deliverEmail('to@test.com', 'Subject', '<p>hi</p>')).toEqual({ outcome: 'failed', reason: 'boom' });
    });

    it('logs a masked recipient when the send succeeds, is refused or throws', async () => {
        sendMock
            .mockResolvedValueOnce({ data: { id: 'm1' }, error: null })
            .mockResolvedValueOnce({ data: null, error: { name: 'validation_error', message: 'bad recipient' } })
            .mockRejectedValueOnce(new Error('network down'));
        const { deliverEmail } = await import('../emailTransport');

        const sends = Promise.all([1, 2, 3].map(() => deliverEmail('jane@example.org', 'Subject', '<p>hi</p>')));
        await jest.advanceTimersByTimeAsync(2000);
        expect((await sends).map((d) => d.outcome)).toEqual(['sent', 'failed', 'failed']);

        const logged = [...logSpy.mock.calls, ...errorSpy.mock.calls].map((args) => String(args[0])).join('\n');
        expect(logged).toContain('j***@example.org');
        expect(logged).not.toContain('jane@example.org');
    });
});

describe('createSendGate', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('lets the first caller through at once and spaces the rest by the gap', async () => {
        const gate = createSendGate(500);
        const t0 = Date.now();
        const passedAt: number[] = [];
        const waits = [0, 1, 2].map(() => gate().then(() => passedAt.push(Date.now() - t0)));

        await jest.advanceTimersByTimeAsync(0);
        expect(passedAt).toEqual([0]);

        await jest.advanceTimersByTimeAsync(1000);
        await Promise.all(waits);
        expect(passedAt).toEqual([0, 500, 1000]);
    });

    it('does not delay a caller who arrives after the gap has passed', async () => {
        const gate = createSendGate(500);
        await gate();
        await jest.advanceTimersByTimeAsync(800);

        const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
        await gate();
        expect(setTimeoutSpy).not.toHaveBeenCalled();
        setTimeoutSpy.mockRestore();
    });
});

describe('runPaced pacing', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('runs 12 thunks in chunks of 5/5/2 with 2 gaps, preserving order', async () => {
        const started: number[] = [];
        const tasks = Array.from({ length: 12 }, (_, i) => async () => {
            started.push(i);
            return i;
        });
        const setTimeoutSpy = jest.spyOn(global, 'setTimeout');

        const resultsPromise = runPaced(tasks);

        // Before advancing any timers, only the first chunk (5) has run.
        await Promise.resolve();
        await Promise.resolve();
        expect(started).toEqual([0, 1, 2, 3, 4]);

        await jest.advanceTimersByTimeAsync(1000);
        expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

        await jest.advanceTimersByTimeAsync(1000);
        expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

        const results = await resultsPromise;
        expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

        // Exactly 2 gaps (between chunk 1→2 and chunk 2→3); no gap after the last chunk.
        expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
        expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1000);

        setTimeoutSpy.mockRestore();
    });
});
