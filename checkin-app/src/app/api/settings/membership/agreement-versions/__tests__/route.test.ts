/**
 * @jest-environment node
 */
/**
 * Unit tests for /api/settings/membership/agreement-versions: adoption is the Board's
 * alone, a malformed body never reaches the service, a refusal reads in the Board's
 * words, and nothing outside the registered view leaves.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { AgreementAdoptionError } from '@/lib/membership/agreementAdoption';
import * as route from '../route';
import { GET, POST } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const adoptMock = jest.fn();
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
        adoptAgreementVersion: (...args: unknown[]) => adoptMock(...args),
        listAgreementVersions: () => listMock(),
    };
});

const mockSession = jest.mocked(getServerSession);

const URL = 'http://localhost/api/settings/membership/agreement-versions';
const post = (body: unknown) => new Request(URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) as unknown as NextRequest;

const board = { user: { id: 3, isSysadmin: false, isBoardMember: true } };
const sysadmin = { user: { id: 4, isSysadmin: true, isBoardMember: false } };

const version = {
    document: 'MEMBERSHIP', version: 8, s3Key: 'agreements/membership/8.pdf', sha256: 'abc', byteSize: 10, pageCount: 3,
    minimumVersion: 8, resignTiming: 'NOW', note: 'new waiver', adoptedAt: null, adoptedById: 3,
};

beforeEach(() => {
    jest.clearAllMocks();
    adoptMock.mockResolvedValue({ adopted: false, previousMinimumVersion: 7, requestsCancelled: 0, agreementsOpened: 0, version });
    listMock.mockResolvedValue([{ ...version, adoptedAt: new Date('2026-11-01') }]);
});

describe('POST /api/settings/membership/agreement-versions', () => {
    it('refuses a sysadmin: adoption is the Board\'s alone', async () => {
        mockSession.mockResolvedValue(sysadmin);
        expect((await POST(post({ document: 'MEMBERSHIP', minimumVersion: 8 }))).status).toBe(403);
        expect(adoptMock).not.toHaveBeenCalled();
    });

    it('400s a malformed body without reaching the service', async () => {
        mockSession.mockResolvedValue(board);
        for (const body of [{ document: 'OTHER', minimumVersion: 8 }, { document: 'MEMBERSHIP' }, { document: 'MEMBERSHIP', minimumVersion: 8, resignTiming: 'LATER' }]) {
            expect((await POST(post(body))).status).toBe(400);
        }
        expect(adoptMock).not.toHaveBeenCalled();
    });

    it('passes the Board member and the request through, and returns the adoption with its version', async () => {
        mockSession.mockResolvedValue(board);
        const res = await POST(post({ document: 'MEMBERSHIP', minimumVersion: 8, resignTiming: 'NOW', note: 'new waiver', sha256: 'abc' }));
        expect(res.status).toBe(200);
        expect(adoptMock).toHaveBeenCalledWith(3, { document: 'MEMBERSHIP', minimumVersion: 8, resignTiming: 'NOW', note: 'new waiver', sha256: 'abc' });
        const body = await res.json();
        expect(body).toMatchObject({ adopted: false, previousMinimumVersion: 7, version: { version: 8, sha256: 'abc', s3Key: 'agreements/membership/8.pdf' } });
        expect(body.version).not.toHaveProperty('adoptedById');
    });

    it('drops a version number from the body: the service picks the next one', async () => {
        mockSession.mockResolvedValue(board);
        expect((await POST(post({ document: 'MEMBERSHIP', minimumVersion: 8, version: 99, sha256: 'abc' }))).status).toBe(200);
        const [, request] = adoptMock.mock.calls[0];
        expect(request).not.toHaveProperty('version');
        expect(request).toEqual({ document: 'MEMBERSHIP', minimumVersion: 8, resignTiming: null, note: null, sha256: 'abc' });
    });

    it('answers a refusal with its status and words', async () => {
        mockSession.mockResolvedValue(board);
        adoptMock.mockRejectedValue(new AgreementAdoptionError('file_changed', 'The file changed after it was checked.'));
        const res = await POST(post({ document: 'KEY_VOLUNTEER', minimumVersion: 3, sha256: 'old' }));
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: 'The file changed after it was checked.', code: 'file_changed' });
    });
});

describe('GET /api/settings/membership/agreement-versions', () => {
    it('lists the versions for a sysadmin, without who adopted them', async () => {
        mockSession.mockResolvedValue(sysadmin);
        const res = await GET(new Request(URL) as unknown as NextRequest);
        expect(res.status).toBe(200);
        const { versions } = await res.json();
        expect(versions).toEqual([expect.objectContaining({ version: 8, minimumVersion: 8 })]);
        expect(versions[0]).not.toHaveProperty('adoptedById');
    });
});


describe('agreement-versions route module', () => {
    it('serves only GET and POST: no verb deletes or edits a version', () => {
        const verbs = Object.keys(route).filter((name) => /^[A-Z]+$/.test(name));
        expect(verbs.sort()).toEqual(['GET', 'POST']);
    });
});
