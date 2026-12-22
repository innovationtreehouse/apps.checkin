/**
 * @jest-environment node
 */
/**
 * Unit tests for POST /api/membership/renew — auth gating and the
 * RenewalError → HTTP status mapping (404 not_found / 409 wrong_phase),
 * which had no coverage. The renewal business logic is mocked; this pins the
 * route's auth + error translation contract.
 */
import { POST } from '../route';
import { openRenewalForUser } from '@/lib/membership/leadRenewal';
import { ArchivedHouseholdError } from '@/lib/household/archiveGuard';
import { logBackendError } from '@/lib/logger';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/logger', () => ({ ...jest.requireActual('@/lib/logger'), logBackendError: jest.fn() }));

jest.mock('@/lib/membership/renewal', () => {
    class RenewalError extends Error {
        constructor(public readonly code: 'not_found' | 'wrong_phase' | 'not_lead', message: string) {
            super(message);
            this.name = 'RenewalError';
        }
    }
    return { beginRenewalForUser: jest.fn(), RenewalError };
});
jest.mock('@/lib/membership/leadRenewal', () => ({ openRenewalForUser: jest.fn() }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockSession = require('next-auth/next').getServerSession;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const renewal = require('@/lib/membership/renewal');

function renewReq(body?: unknown) {
    const init = body === undefined ? { method: 'POST' } : { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } };
    return new Request('http://localhost/api/membership/renew', init) as unknown as import('next/server').NextRequest;
}

describe('POST /api/membership/renew', () => {
    beforeEach(() => jest.clearAllMocks());

    it('401 when unauthenticated', async () => {
        mockSession.mockResolvedValue(null);
        const res = await POST(renewReq());
        expect(res.status).toBe(401);
        expect(renewal.beginRenewalForUser).not.toHaveBeenCalled();
    });

    it('200 and returns the process on success', async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        renewal.beginRenewalForUser.mockResolvedValue({ id: 99, status: 'PENDING_PAYMENT' });
        const res = await POST(renewReq());
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.process.id).toBe(99);
        expect(renewal.beginRenewalForUser).toHaveBeenCalledWith(7);
    });

    it('404 when there is no membership to renew (RenewalError not_found)', async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        renewal.beginRenewalForUser.mockRejectedValue(new renewal.RenewalError('not_found', 'No membership'));
        const res = await POST(renewReq());
        expect(res.status).toBe(404);
        expect((await res.json()).code).toBe('not_found');
    });

    it('409 when the membership is in the wrong phase (RenewalError wrong_phase)', async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        renewal.beginRenewalForUser.mockRejectedValue(new renewal.RenewalError('wrong_phase', 'Not renewable yet'));
        const res = await POST(renewReq());
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('wrong_phase');
    });

    it('500 on an unexpected error', async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        renewal.beginRenewalForUser.mockRejectedValue(new Error('db down'));
        const res = await POST(renewReq());
        expect(res.status).toBe(500);
        expect(logBackendError).toHaveBeenCalledWith(new Error('db down'), 'POST /api/membership/renew');
    });

    it('opens the renewal when asked to open, and does not confirm one', async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        jest.mocked(openRenewalForUser).mockResolvedValue({ id: 50, kind: 'RENEWAL', status: 'PENDING_RENEWAL' } as Awaited<ReturnType<typeof openRenewalForUser>>);
        const res = await POST(renewReq({ open: true }));
        expect(res.status).toBe(200);
        expect((await res.json()).process).toEqual({ id: 50, kind: 'RENEWAL', status: 'PENDING_RENEWAL' });
        expect(openRenewalForUser).toHaveBeenCalledWith(7);
        expect(renewal.beginRenewalForUser).not.toHaveBeenCalled();
    });

    it('confirms, not opens, without the open flag', async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        renewal.beginRenewalForUser.mockResolvedValue({ id: 99, kind: 'RENEWAL', status: 'PENDING_EXTERNAL_ACTION' });
        await POST(renewReq({ open: 'yes' }));
        expect(renewal.beginRenewalForUser).toHaveBeenCalledWith(7);
        expect(openRenewalForUser).not.toHaveBeenCalled();
    });

    it('403 when a non-lead asks to open (RenewalError not_lead)', async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        jest.mocked(openRenewalForUser).mockRejectedValue(new renewal.RenewalError('not_lead', 'Only a household lead can renew the membership.'));
        const res = await POST(renewReq({ open: true }));
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe('not_lead');
    });

    it('409 with the reason when the household is archived', async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        jest.mocked(openRenewalForUser).mockRejectedValue(new ArchivedHouseholdError());
        const res = await POST(renewReq({ open: true }));
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: expect.stringMatching(/household is archived/), code: 'household_archived' });
    });
});
