/**
 * @jest-environment node
 */
/**
 * Unit tests for /api/settings/membership/agreement-minimum: a change is the Board's
 * alone, a malformed body never reaches the service, a refusal reads in the Board's
 * words, and nothing outside the registered view leaves.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { AgreementAdoptionError } from '@/lib/membership/agreementAdoption';
import { GET, POST } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const changeMock = jest.fn();
const listMock = jest.fn();
jest.mock('@/lib/membership/agreementAdoption', () => {
    class AgreementAdoptionError extends Error {
        readonly status = 409;
        constructor(public readonly code: string, message: string) {
            super(message);
        }
    }
    return {
        AgreementAdoptionError,
        changeAgreementMinimum: (...args: unknown[]) => changeMock(...args),
        listAgreementMinimumChanges: () => listMock(),
    };
});

const mockSession = jest.mocked(getServerSession);

const URL = 'http://localhost/api/settings/membership/agreement-minimum';
const post = (body: unknown) => new Request(URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) as unknown as NextRequest;

const board = { user: { id: 3, isSysadmin: false, isBoardMember: true } };
const sysadmin = { user: { id: 4, isSysadmin: true, isBoardMember: false } };

const change = { document: 'MEMBERSHIP', minimumVersion: 8, resignTiming: 'NOW', note: 'Section 4 binds every adult', changedAt: new Date('2026-12-01'), changedById: 3 };

beforeEach(() => {
    jest.clearAllMocks();
    changeMock.mockResolvedValue({ changed: true, previousMinimumVersion: 7, requestsCancelled: 2, agreementsOpened: 5, change });
    listMock.mockResolvedValue([change]);
});

describe('POST /api/settings/membership/agreement-minimum', () => {
    it('refuses a sysadmin: changing the minimum is the Board\'s alone', async () => {
        mockSession.mockResolvedValue(sysadmin);
        expect((await POST(post({ document: 'MEMBERSHIP', minimumVersion: 8 }))).status).toBe(403);
        expect(changeMock).not.toHaveBeenCalled();
    });

    it('400s a malformed body without reaching the service', async () => {
        mockSession.mockResolvedValue(board);
        for (const body of [{ document: 'OTHER', minimumVersion: 8 }, { document: 'MEMBERSHIP' }, { document: 'MEMBERSHIP', minimumVersion: 8, resignTiming: 'LATER' }, { document: 'MEMBERSHIP', minimumVersion: 8, note: 4 }]) {
            expect((await POST(post(body))).status).toBe(400);
        }
        expect(changeMock).not.toHaveBeenCalled();
    });

    it('passes the Board member and the request through, and returns the change without who made it', async () => {
        mockSession.mockResolvedValue(board);
        const res = await POST(post({ document: 'MEMBERSHIP', minimumVersion: 8, resignTiming: 'NOW', note: 'Section 4 binds every adult' }));
        expect(res.status).toBe(200);
        expect(changeMock).toHaveBeenCalledWith(3, { document: 'MEMBERSHIP', minimumVersion: 8, resignTiming: 'NOW', note: 'Section 4 binds every adult' });
        const body = await res.json();
        expect(body).toMatchObject({ changed: true, previousMinimumVersion: 7, requestsCancelled: 2, agreementsOpened: 5, change: { minimumVersion: 8, resignTiming: 'NOW' } });
        expect(body.change).not.toHaveProperty('changedById');
    });

    it('answers a refusal with its status and words', async () => {
        mockSession.mockResolvedValue(board);
        changeMock.mockRejectedValue(new AgreementAdoptionError('minimum_changed', 'The minimum changed while you were deciding.'));
        const res = await POST(post({ document: 'KEY_VOLUNTEER', minimumVersion: 3 }));
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: 'The minimum changed while you were deciding.', code: 'minimum_changed' });
    });
});

describe('GET /api/settings/membership/agreement-minimum', () => {
    it('lists the changes for a sysadmin, without who made them', async () => {
        mockSession.mockResolvedValue(sysadmin);
        const res = await GET(new Request(URL) as unknown as NextRequest);
        expect(res.status).toBe(200);
        const { changes } = await res.json();
        expect(changes).toEqual([expect.objectContaining({ minimumVersion: 8, resignTiming: 'NOW' })]);
        expect(changes[0]).not.toHaveProperty('changedById');
    });
});
