/**
 * @jest-environment node
 *
 * What adopting an agreement version or raising its minimum refuses, and what a
 * failure after the commit leaves done. The database and the file read are mocked;
 * agreementAdoption.integration.test.ts drives the writes.
 */
import prisma from '@/lib/prisma';
import { adoptAgreementVersion, changeAgreementMinimum } from '@/lib/membership/agreementAdoption';
import { peopleOwingResign, type PersonOwing } from '@/lib/membership/agreementResign';
import { agreementMinimum, currentAgreementVersion } from '@/lib/membership/agreementVersions';
import { readAgreementFile } from '@/lib/membership/contract/agreementVersionFile';
import { recallSigningRequests } from '@/lib/membership/keyVolunteer';
import { openPersonAgreement } from '@/lib/membership/personAgreementTriggers';

const mockTx = {
    $executeRaw: jest.fn(),
    agreementDocumentVersion: { create: jest.fn() },
    agreementMinimumChange: { create: jest.fn() },
    orgMembershipProcess: { findMany: jest.fn().mockResolvedValue([]) },
    boardSettings: { findUnique: jest.fn().mockResolvedValue({ orgMembershipYearBoundary: new Date('2000-09-01') }) },
    auditLog: { create: jest.fn() },
};

jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(mockTx)) } }));
jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn().mockResolvedValue(new Date('2026-10-01')) }));
jest.mock('@/lib/lockOrder', () => ({ lockOrgMembershipRows: jest.fn(), lockPersonRows: jest.fn() }));
jest.mock('@/lib/membership/agreementVersions', () => ({
    ...jest.requireActual('@/lib/membership/agreementVersions'),
    agreementBaselineVersion: jest.fn().mockResolvedValue(7),
    agreementMinimum: jest.fn(),
    currentAgreementVersion: jest.fn(),
}));
jest.mock('@/lib/membership/contract/agreementVersionFile', () => ({
    ...jest.requireActual('@/lib/membership/contract/agreementVersionFile'),
    readAgreementFile: jest.fn(),
}));
jest.mock('@/lib/membership/agreementResign', () => ({ peopleOwingResign: jest.fn() }));
jest.mock('@/lib/membership/householdResign', () => ({ householdsOwingResign: jest.fn().mockResolvedValue([]) }));
jest.mock('@/lib/membership/keyVolunteer', () => ({ recallSigningRequests: jest.fn() }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({
    openPersonAgreement: jest.fn(),
    personLatestPaidYear: jest.fn().mockResolvedValue(2026),
}));

type Version = NonNullable<Awaited<ReturnType<typeof currentAgreementVersion>>>;
const MEMBERSHIP_7 = { document: 'MEMBERSHIP', version: 7, s3Key: 'agreements/membership/7.pdf', minimumVersion: 6 } as Version;
const BOARD = 3;

beforeEach(() => {
    jest.mocked(currentAgreementVersion).mockReset().mockResolvedValue(MEMBERSHIP_7);
    jest.mocked(agreementMinimum).mockReset().mockResolvedValue(6);
    jest.mocked(readAgreementFile).mockReset().mockResolvedValue({ ok: true, facts: { sha256: 'm8', byteSize: 10, pageCount: 2 } });
    jest.mocked(prisma.$transaction).mockClear();
    mockTx.agreementDocumentVersion.create.mockReset().mockResolvedValue({ id: 1, adoptedAt: new Date('2026-10-01') });
    mockTx.agreementMinimumChange.create.mockReset().mockResolvedValue({ id: 1, changedAt: new Date('2026-10-01') });
});

describe('adoptAgreementVersion', () => {
    const adopt = (over: Partial<Parameters<typeof adoptAgreementVersion>[1]> = {}) =>
        adoptAgreementVersion(BOARD, { document: 'MEMBERSHIP', minimumVersion: 6, sha256: 'm8', ...over });

    it.each([0, 6.5, 9])('refuses a minimum of %p for version 8, before reading the file', async (minimumVersion) => {
        await expect(adopt({ minimumVersion })).rejects.toMatchObject({ code: 'invalid', status: 400 });
        expect(readAgreementFile).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('refuses "re-sign now" when the minimum does not go up, since nobody would be asked to sign', async () => {
        await expect(adopt({ resignTiming: 'NOW' })).rejects.toMatchObject({ code: 'invalid' });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('refuses when the minimum changed while the Board was deciding, adopting nothing', async () => {
        jest.mocked(agreementMinimum).mockResolvedValueOnce(6).mockResolvedValueOnce(7);
        await expect(adopt()).rejects.toMatchObject({ code: 'minimum_changed', status: 409 });
        expect(mockTx.agreementDocumentVersion.create).not.toHaveBeenCalled();
    });

    it('tells the second of two people adopting the same version that it is already adopted', async () => {
        mockTx.agreementDocumentVersion.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
        await expect(adopt()).rejects.toMatchObject({ code: 'already_adopted', status: 409 });
    });

    it.each(['MEMBERSHIP', 'KEY_VOLUNTEER'] as const)('a %s wording fix that leaves the minimum alone asks nobody to sign again', async (document) => {
        jest.mocked(openPersonAgreement).mockClear();
        jest.mocked(recallSigningRequests).mockClear();
        mockTx.orgMembershipProcess.findMany.mockClear();

        await expect(adopt({ document })).resolves.toMatchObject({
            adopted: true, previousMinimumVersion: 6, requestsCancelled: 0, agreementsOpened: 0,
        });

        expect(mockTx.agreementDocumentVersion.create).toHaveBeenCalledTimes(1);
        expect(mockTx.agreementDocumentVersion.create.mock.calls[0][0].data).toMatchObject({ document, version: 8, minimumVersion: 6, resignTiming: null });
        // Reading the open requests is the first step of cancelling them.
        expect(mockTx.orgMembershipProcess.findMany).not.toHaveBeenCalled();
        expect(openPersonAgreement).not.toHaveBeenCalled();
        expect(jest.mocked(recallSigningRequests).mock.calls.flatMap(([ids]) => ids)).toEqual([]);
    });
});

describe('changeAgreementMinimum', () => {
    it('refuses before any version is adopted', async () => {
        jest.mocked(currentAgreementVersion).mockResolvedValue(null);
        jest.mocked(agreementMinimum).mockResolvedValue(null);
        await expect(changeAgreementMinimum(BOARD, { document: 'MEMBERSHIP', minimumVersion: 7 })).rejects.toMatchObject({ code: 'not_set_up', status: 409 });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("keeps the raise and opens everyone else's agreement when one person's fails to open", async () => {
        const owing = (personId: number, requestOpen = false): PersonOwing =>
            ({ personId, requestOpen, personName: null, householdId: 5, householdName: null, signedVersion: 6, processId: null });
        jest.mocked(peopleOwingResign).mockResolvedValue([owing(11), owing(12), owing(13, true)]);
        jest.mocked(openPersonAgreement).mockRejectedValueOnce(new Error('lock timeout')).mockResolvedValueOnce({ id: 90 } as Awaited<ReturnType<typeof openPersonAgreement>>);
        const errors = jest.spyOn(console, 'error').mockImplementation(() => {});

        const result = await changeAgreementMinimum(BOARD, { document: 'MEMBERSHIP', minimumVersion: 7, resignTiming: 'NOW' });

        expect(result).toMatchObject({ changed: true, previousMinimumVersion: 6, agreementsOpened: 1, change: { minimumVersion: 7, resignTiming: 'NOW' } });
        // Person 13 already has a request open.
        expect(jest.mocked(openPersonAgreement).mock.calls.map(([personId]) => personId)).toEqual([11, 12]);
        errors.mockRestore();
    });
});
