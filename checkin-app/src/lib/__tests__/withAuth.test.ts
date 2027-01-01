/**
 * @jest-environment node
 *
 * Direct unit test for the withAuth authorization gate (src/lib/auth.ts).
 * withAuth fronts the ~91 routes not in the security registry; its branches are
 * otherwise only hit incidentally through curated authz integration tests. Pin
 * them here by mocking the request authenticators (kiosk signature + session).
 */

import { NextResponse } from 'next/server';
import { notFound, redirect } from 'next/navigation';
import { withAuth } from '@/lib/auth';
import { getServerSession } from 'next-auth/next';
import { getKioskPublicKeys, verifyKioskSignature } from '@/lib/verify-kiosk';
import { ORG_DOMAIN } from '@/lib/config';
import { logBackendError } from '@/lib/logger';
import type { AuthenticatedUser } from '@/types/auth';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/auth-options', () => ({ authOptions: {} }));
jest.mock('@/lib/verify-kiosk', () => ({
    getKioskPublicKeys: jest.fn(),
    verifyKioskSignature: jest.fn(),
}));
jest.mock('@/lib/logger', () => ({ logBackendError: jest.fn(), logger: { error: jest.fn() } }));

const mockSession = getServerSession as jest.Mock;
const mockPubKeys = getKioskPublicKeys as jest.Mock;
const mockVerify = verifyKioskSignature as jest.Mock;

// A handler we can assert was / wasn't reached. Returns 200 so a pass is distinguishable.
// No declared params — jest.fn still records the (req, auth) the gate forwards in mock.calls.
const handler = jest.fn(async () => NextResponse.json({ ok: true }, { status: 200 }));

const sessionReq = () => new Request('http://localhost/api/whatever') as never;
const kioskReq = () =>
    new Request('http://localhost/api/whatever', {
        headers: { 'x-kiosk-signature': 'sig' },
    }) as never;

function user(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
    return { id: 1, householdId: 10, ...overrides } as AuthenticatedUser;
}

beforeEach(() => {
    jest.clearAllMocks();
    // Default: no kiosk keys configured → kiosk signature path is inert.
    mockPubKeys.mockReturnValue([]);
    mockVerify.mockReturnValue({ ok: false });
    mockSession.mockResolvedValue(null);
});

describe('withAuth', () => {
    it('returns 401 and skips the handler for an unauthenticated request', async () => {
        const route = withAuth({}, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    it('returns 401 for a denied household, treating it as unauthenticated', async () => {
        mockSession.mockResolvedValue({ user: user({ denied: true, isSysadmin: true }) });
        // Even a route that would otherwise admit this user is locked out.
        const route = withAuth({ roles: ['isSysadmin'] }, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    // NextAuth still builds session.user from the empty token the jwt callback returns
    // when the person's re-sync lookup misses (merged away / deleted).
    it.each([
        ['an empty-token session (no id)', { name: undefined, email: undefined, image: undefined }],
        ['the dev guest persona (non-numeric id)', { id: 'guest', name: 'Logged out' }],
    ])('returns 401 for %s', async (_label, sessionUser) => {
        mockSession.mockResolvedValue({ user: sessionUser });
        const route = withAuth({}, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    it('returns 403 for a kiosk request on a route without allowKiosk', async () => {
        mockPubKeys.mockReturnValue(['key']);
        mockVerify.mockReturnValue({ ok: true });
        const route = withAuth({}, handler);
        const res = await route(kioskReq());

        expect(res.status).toBe(403);
        expect(handler).not.toHaveBeenCalled();
    });

    it('returns 403 for a kiosk request that is not a GET, even on an allowKiosk route', async () => {
        mockPubKeys.mockReturnValue(['key']);
        mockVerify.mockReturnValue({ ok: true });
        const route = withAuth({ allowKiosk: true }, handler);
        const res = await route(new Request('http://localhost/api/whatever', {
            method: 'POST',
            headers: { 'x-kiosk-signature': 'sig' },
            body: JSON.stringify({ any: 'thing' }),
        }) as never);

        expect(res.status).toBe(403);
        expect(handler).not.toHaveBeenCalled();
    });

    it('returns 403 for a session lacking all required roles', async () => {
        mockSession.mockResolvedValue({ user: user({ isSysadmin: false, isBoardMember: false }) });
        const route = withAuth({ roles: ['isSysadmin', 'isBoardMember'] }, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(403);
        expect(handler).not.toHaveBeenCalled();
    });

    it('invokes the handler for a kiosk request on an allowKiosk route, carrying the signing key fingerprint', async () => {
        mockPubKeys.mockReturnValue(['key']);
        mockVerify.mockReturnValue({ ok: true, keyFingerprint: '0123456789abcdef' });
        const route = withAuth({ allowKiosk: true }, handler);
        const res = await route(kioskReq());

        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
        // calls tuple is typed empty (handler declares no params); cast to read forwarded auth.
        expect((handler.mock.calls[0] as unknown[])[1]).toEqual({ type: 'kiosk', keyFingerprint: '0123456789abcdef' });
    });

    it('invokes the handler for a session holding a required role', async () => {
        mockSession.mockResolvedValue({ user: user({ isBoardMember: true }) });
        const route = withAuth({ roles: ['isSysadmin', 'isBoardMember'] }, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
    });
});

/**
 * ops-stg ACCESS GATE — the API trust-boundary chokepoint (authenticateRequest, which
 * every withAuth route calls through). ops-stg runs a scrubbed copy of PRODUCTION data
 * behind PROD's Google OAuth client, deliberately unrestricted to the org workspace, so
 * ANY Google account can complete sign-in — canAccessStaging is the sysadmin-settable
 * escape hatch for an explicitly-admitted outside collaborator. This is applied
 * UNCONDITIONALLY inside authenticateRequest (not just for `withAuth` routes with a
 * `roles` list), so even a route with no role requirement at all is covered.
 */
describe('withAuth — ops-stg access gate', () => {
    const ORIGINAL_ENV = process.env.CHECKIN_ENV;
    beforeEach(() => { process.env.CHECKIN_ENV = 'stg'; });
    afterEach(() => {
        if (ORIGINAL_ENV === undefined) delete process.env.CHECKIN_ENV;
        else process.env.CHECKIN_ENV = ORIGINAL_ENV;
    });

    it('401s an anonymous request, never reaching the handler', async () => {
        const route = withAuth({}, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    it('401s an authenticated non-org session with canAccessStaging unset (false), even with no role requirement', async () => {
        mockSession.mockResolvedValue({ user: user({ hd: 'gmail.com', emailVerified: true }) });
        const route = withAuth({}, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    it('401s an org email whose emailVerified is false', async () => {
        mockSession.mockResolvedValue({ user: user({ hd: ORG_DOMAIN, emailVerified: false }) });
        const route = withAuth({}, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    it('admits an authenticated non-org session with canAccessStaging=true', async () => {
        mockSession.mockResolvedValue({ user: user({ hd: 'gmail.com', emailVerified: true, canAccessStaging: true }) });
        const route = withAuth({}, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('admits a verified org member', async () => {
        mockSession.mockResolvedValue({ user: user({ hd: ORG_DOMAIN, emailVerified: true }) });
        const route = withAuth({}, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('canAccessStaging alone does not satisfy a route role requirement — the gate only widens WHO gets in, not WHAT they can do', async () => {
        mockSession.mockResolvedValue({ user: user({ hd: 'gmail.com', emailVerified: true, canAccessStaging: true, isSysadmin: false }) });
        const route = withAuth({ roles: ['isSysadmin'] }, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(403);
        expect(handler).not.toHaveBeenCalled();
    });

    it('denies a kiosk request too (no org/flag claims to satisfy the predicate)', async () => {
        mockPubKeys.mockReturnValue(['key']);
        mockVerify.mockReturnValue({ ok: true });
        const route = withAuth({ allowKiosk: true }, handler);
        const res = await route(kioskReq());

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    it('is inert outside staging: the same non-org session that was 401d above now succeeds once CHECKIN_ENV is not stg', async () => {
        process.env.CHECKIN_ENV = 'prod';
        mockSession.mockResolvedValue({ user: user({ hd: 'gmail.com', emailVerified: true }) });
        const route = withAuth({}, handler);
        const res = await route(sessionReq());

        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
    });
});

describe('withAuth — dev instance org gate', () => {
    const ORIGINAL_ENV = process.env.CHECKIN_ENV;
    const ORIGINAL_URL = process.env.NEXTAUTH_URL;
    beforeEach(() => {
        process.env.CHECKIN_ENV = 'dev';
        process.env.NEXTAUTH_URL = 'https://ops-dev.innovationtreehouse.org';
    });
    afterEach(() => {
        if (ORIGINAL_ENV === undefined) delete process.env.CHECKIN_ENV;
        else process.env.CHECKIN_ENV = ORIGINAL_ENV;
        if (ORIGINAL_URL === undefined) delete process.env.NEXTAUTH_URL;
        else process.env.NEXTAUTH_URL = ORIGINAL_URL;
    });

    it('401s a session from a Google account outside the org', async () => {
        mockSession.mockResolvedValue({ user: user({ hd: null, emailVerified: true }) });
        const res = await withAuth({}, handler)(sessionReq());

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    it('401s an org email whose emailVerified is false', async () => {
        mockSession.mockResolvedValue({ user: user({ hd: ORG_DOMAIN, emailVerified: false }) });
        const res = await withAuth({}, handler)(sessionReq());

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    it('admits a verified org member', async () => {
        mockSession.mockResolvedValue({ user: user({ hd: ORG_DOMAIN, emailVerified: true }) });
        const res = await withAuth({}, handler)(sessionReq());

        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('admits a minted persona carrying the org gate claims', async () => {
        mockSession.mockResolvedValue({
            user: user({ hd: ORG_DOMAIN, emailVerified: true, impersonatedBy: 'org@innovationtreehouse.org' }),
        });
        const res = await withAuth({}, handler)(sessionReq());

        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('admits a keyed kiosk, which carries no session claims', async () => {
        mockPubKeys.mockReturnValue(['key']);
        mockVerify.mockReturnValue({ ok: true });
        const res = await withAuth({ allowKiosk: true }, handler)(kioskReq());

        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('is off on dev at localhost, as under plain jest: the same non-org session succeeds', async () => {
        process.env.NEXTAUTH_URL = 'http://localhost:4000';
        mockSession.mockResolvedValue({ user: user({ hd: null, emailVerified: true }) });
        const res = await withAuth({}, handler)(sessionReq());

        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('is inert on local: the same non-org session succeeds', async () => {
        process.env.CHECKIN_ENV = 'local';
        mockSession.mockResolvedValue({ user: user({ hd: null, emailVerified: true }) });
        // On local a cookieless request counts as a keyless kiosk, so this one carries a cookie.
        const req = new Request('http://localhost/api/whatever', { headers: { cookie: 'next-auth.session-token=x' } }) as never;
        const res = await withAuth({}, handler)(req);

        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
    });
});

describe('withAuth — handler throws', () => {
    let consoleError: jest.SpyInstance;
    beforeEach(() => {
        mockSession.mockResolvedValue({ user: user() });
        consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => consoleError.mockRestore());

    const throwing = (thrown: unknown) => withAuth({}, async () => { throw thrown; });

    it('turns an uncaught error into a logged JSON 500', async () => {
        const boom = new Error('boom');
        const res = await throwing(boom)(new Request('http://localhost/api/whatever?email=x', { method: 'PATCH' }) as never);

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'Internal Server Error' });
        expect(logBackendError).toHaveBeenCalledWith(boom, 'PATCH /api/whatever');
    });

    it('lets redirect() propagate', async () => {
        const route = withAuth({}, async () => redirect('/elsewhere'));
        await expect(route(sessionReq())).rejects.toThrow('NEXT_REDIRECT');
        expect(logBackendError).not.toHaveBeenCalled();
    });

    it('lets notFound() propagate', async () => {
        const route = withAuth({}, async () => notFound());
        await expect(route(sessionReq())).rejects.toThrow();
        expect(logBackendError).not.toHaveBeenCalled();
    });
});

describe('withAuth — sign-in throws', () => {
    const boom = new Error('sign-in is down');
    let consoleError: jest.SpyInstance;
    beforeEach(() => {
        consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => consoleError.mockRestore());

    it('records the failure once, answers the opaque 500 and never runs the handler', async () => {
        mockSession.mockRejectedValue(boom);
        const route = withAuth({ roles: ['isSysadmin'] }, handler);
        const res = await route(new Request('http://localhost/api/whatever?email=x', { method: 'PATCH' }));

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'Internal Server Error' });
        expect(logBackendError).toHaveBeenCalledTimes(1);
        expect(logBackendError).toHaveBeenCalledWith(boom, 'PATCH /api/whatever');
        expect(handler).not.toHaveBeenCalled();
    });

    it('still answers the opaque 500 when the log write fails', async () => {
        mockSession.mockRejectedValue(boom);
        jest.mocked(logBackendError).mockRejectedValueOnce(new Error('log is down'));
        const res = await withAuth({}, handler)(sessionReq());

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'Internal Server Error' });
        expect(handler).not.toHaveBeenCalled();
    });

    it("lets Next's control flow propagate", async () => {
        mockSession.mockImplementation(async () => redirect('/elsewhere'));

        await expect(withAuth({}, handler)(sessionReq())).rejects.toThrow('NEXT_REDIRECT');
        expect(logBackendError).not.toHaveBeenCalled();
        expect(handler).not.toHaveBeenCalled();
    });

    it('logs nothing for a 401 or a 403', async () => {
        expect((await withAuth({}, handler)(sessionReq())).status).toBe(401);
        mockSession.mockResolvedValue({ user: user() });
        expect((await withAuth({ roles: ['isSysadmin'] }, handler)(sessionReq())).status).toBe(403);

        expect(logBackendError).not.toHaveBeenCalled();
        expect(consoleError).not.toHaveBeenCalled();
    });
});

describe('withAuth — kiosk routes while no signing key is configured', () => {
    const ORIGINAL_ENV = process.env.CHECKIN_ENV;
    afterEach(() => {
        if (ORIGINAL_ENV === undefined) delete process.env.CHECKIN_ENV;
        else process.env.CHECKIN_ENV = ORIGINAL_ENV;
    });

    it.each(['prod', 'stg', 'dev'])('401s an unsigned request on %s', async (env) => {
        process.env.CHECKIN_ENV = env;
        const res = await withAuth({ allowKiosk: true }, handler)(sessionReq());

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    it('401s a request carrying a signature nothing can check on prod', async () => {
        process.env.CHECKIN_ENV = 'prod';
        const res = await withAuth({ allowKiosk: true }, handler)(kioskReq());

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    it('admits an unsigned request as the kiosk on a local laptop only', async () => {
        process.env.CHECKIN_ENV = 'local';
        const res = await withAuth({ allowKiosk: true }, handler)(sessionReq());

        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledWith(expect.anything(), { type: 'kiosk' }, undefined);
    });

    it('does not take a browser with a cookie for the kiosk on a local laptop', async () => {
        process.env.CHECKIN_ENV = 'local';
        const req = new Request('http://localhost/api/whatever', { headers: { cookie: 'theme=dark' } }) as never;
        const res = await withAuth({ allowKiosk: true }, handler)(req);

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });
});
