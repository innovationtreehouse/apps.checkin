/**
 * @jest-environment node
 *
 * The nightly agreement file check and its System status rows when a file can't be
 * read, when no version is adopted, and when the rows can't be read at all.
 */
import prisma from '@/lib/prisma';
import { agreementVersionChecks, checkAgreementFiles } from '@/lib/membership/agreementFileCheck';
import { agreementMinimum, currentAgreementVersion } from '@/lib/membership/agreementVersions';
import { readAgreementObject, sha256Hex } from '@/lib/membership/contract/agreementVersionFile';

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        agreementDocumentVersion: { findMany: jest.fn() },
        integrationErrorLog: { findMany: jest.fn(), updateMany: jest.fn(), createMany: jest.fn() },
        orgMembershipProcess: { count: jest.fn().mockResolvedValue(0) },
        personRole: { count: jest.fn().mockResolvedValue(0) },
        $transaction: jest.fn(),
    },
}));
jest.mock('@/lib/membership/agreementVersions', () => ({
    ...jest.requireActual('@/lib/membership/agreementVersions'),
    agreementBaselineVersion: jest.fn().mockResolvedValue(7),
    agreementMinimum: jest.fn(),
    currentAgreementVersion: jest.fn(),
}));
jest.mock('@/lib/membership/agreementResign', () => ({ listAgreementResign: jest.fn().mockResolvedValue([]) }));
jest.mock('@/lib/membership/contract/agreementVersionFile', () => ({
    ...jest.requireActual('@/lib/membership/contract/agreementVersionFile'),
    readAgreementObject: jest.fn(),
}));

type Version = NonNullable<Awaited<ReturnType<typeof currentAgreementVersion>>>;
const failuresOnRecord = jest.mocked(prisma.integrationErrorLog.findMany);

beforeEach(() => {
    jest.mocked(currentAgreementVersion).mockResolvedValue({ version: 8, s3Key: 'agreements/membership/8.pdf' } as Version);
    jest.mocked(agreementMinimum).mockResolvedValue(7);
    failuresOnRecord.mockReset().mockResolvedValue([]);
});

describe('checkAgreementFiles', () => {
    it('records a file it could not read as a failure, and still checks the rest', async () => {
        const good = Buffer.from('good');
        jest.mocked(prisma.agreementDocumentVersion.findMany).mockResolvedValue([
            { document: 'MEMBERSHIP', version: 7, s3Key: 'agreements/membership/7.pdf', sha256: 'x' },
            { document: 'MEMBERSHIP', version: 8, s3Key: 'agreements/membership/8.pdf', sha256: sha256Hex(good) },
        ] as Awaited<ReturnType<typeof prisma.agreementDocumentVersion.findMany>>);
        jest.mocked(readAgreementObject).mockRejectedValueOnce(new Error('AccessDenied')).mockResolvedValueOnce(good);

        await expect(checkAgreementFiles()).resolves.toEqual({ checked: 2, failures: 1 });

        expect(prisma.integrationErrorLog.createMany).toHaveBeenCalledWith({
            data: [expect.objectContaining({ context: expect.objectContaining({ version: 7, problem: 'unreadable', detail: expect.stringContaining('AccessDenied') }) })],
        });
    });
});

describe('agreementVersionChecks', () => {
    it('is ok for both agreements when every file passed', async () => {
        const rows = await agreementVersionChecks();
        expect(rows.map((r) => [r.id, r.ok])).toEqual([['agreement-versions-membership', true], ['agreement-versions-key-volunteer', true]]);
        expect(rows[0].detail).toContain('Version 8 at agreements/membership/8.pdf, minimum 7.');
    });

    it('is not ok only for the agreement whose file failed', async () => {
        const context = { document: 'KEY_VOLUNTEER', version: 2, s3Key: 'agreements/key-volunteer/2.pdf', problem: 'missing', detail: 'No file there.' };
        failuresOnRecord.mockResolvedValue([{ context }] as unknown as Awaited<ReturnType<typeof prisma.integrationErrorLog.findMany>>);
        const [membership, keyVolunteer] = await agreementVersionChecks();
        expect(membership.ok).toBe(true);
        expect(keyVolunteer).toMatchObject({ ok: false, detail: expect.stringContaining('version 2 (No file there.)') });
    });

    it('is not ok on a deployed instance with no version adopted', async () => {
        jest.mocked(currentAgreementVersion).mockResolvedValue(null);
        jest.mocked(agreementMinimum).mockResolvedValue(null);
        for (const row of await agreementVersionChecks()) expect(row).toMatchObject({ ok: false, detail: expect.stringContaining('No version adopted yet') });
    });

    it('reports one failing row, not a passing one, when the results cannot be read', async () => {
        failuresOnRecord.mockRejectedValue(new Error('connection lost'));
        await expect(agreementVersionChecks()).resolves.toEqual([expect.objectContaining({ id: 'agreement-versions', ok: false, detail: expect.stringContaining('connection lost') })]);
    });
});
