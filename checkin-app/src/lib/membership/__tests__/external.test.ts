/**
 * @jest-environment node
 */
/**
 * Unit tests for external.ts (prisma + config + zoho provider mocked, no DB):
 *   - setZohoEnvelope: refuses a closed application; findProcessByEnvelope: a passthrough.
 *   - getOrCreateContractSigningUrl: the guard chain (not_configured/not_found/
 *     no_household/not_lead/wrong_phase), the mock-mode PDF short-circuit, and
 *     the already-claimed-ids short-circuit.
 *   - advanceExternalIfComplete: the volunteer-designation allowlist is matched
 *     at the PENDING_PAYMENT transition — and only by the race winner; the gate
 *     reads the household's check started from its people's reviews; a paid row
 *     goes to PENDING_BG_CLEARANCE and is handed to the household settle.
 */
import { setZohoEnvelope, findProcessByEnvelope, getOrCreateContractSigningUrl, advanceExternalIfComplete, closeEndedPersonAgreement, markContractSigned, pickUpMissedSignature, raiseDeniedClosedSignature, resetSigning, ExternalError } from '@/lib/membership/external';
import { createHash } from 'node:crypto';
import { SIGN_FIELDS } from '@/lib/membership/contract/signFields';
import { openProcess } from '@/lib/membership/lifecycle';
import { agreementBaselineVersion, agreementMinimum, currentAgreementVersion as currentAgreementVersionFn, lockAgreementMinimum } from '@/lib/membership/agreementVersions';

const currentAgreementVersion = jest.mocked(currentAgreementVersionFn);
const MEMBERSHIP_8 = {
    id: 1, document: 'MEMBERSHIP' as const, version: 8, s3Key: 'agreements/membership/8.pdf', sha256: 'a'.repeat(64), byteSize: 1, pageCount: 1,
    minimumVersion: 7, resignTiming: null, adoptedAt: new Date(), adoptedById: 1, note: null,
};

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        orgMembership: { findUnique: jest.fn() },
        orgMembershipProcess: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), update: jest.fn(), findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn(), count: jest.fn() },
        auditLog: { create: jest.fn() },
        integrationErrorLog: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
        $queryRaw: jest.fn(),
        // signingMockActive reads the dev signing-target radio; null = default ('zoho').
        boardSettings: { findUnique: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn(),
    },
}));

jest.mock('@/lib/membership/review', () => ({
    notifyReviewers: jest.fn().mockResolvedValue(undefined),
    applyVolunteerFamilyStatus: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/lib/membership/agreementVersions', () => ({ agreementMinimum: jest.fn(), agreementBaselineVersion: jest.fn(), currentAgreementVersion: jest.fn(), lockAgreementMinimum: jest.fn() }));
jest.mock('@/lib/membership/signingRequestCopy', () => ({ copySigningToRequests: jest.fn() }));
jest.mock('@/lib/membership/settleHouseholdBg', () => ({ settleAfterEvent: jest.fn() }));
jest.mock('@/lib/membership/householdStatus', () => ({ raiseDeniedHouseholdActivity: jest.fn() }));

jest.mock('@/lib/logger', () => {
    const actual = jest.requireActual('@/lib/logger');
    return { ...actual, logBackendError: jest.fn() };
});

jest.mock('@/lib/config', () => {
    const actual = jest.requireActual('@/lib/config');
    return {
        ...actual,
        config: {
            ...actual.config,
            zohoAvailable: jest.fn(),
            zohoMockActive: jest.fn(),
            isProd: jest.fn(),
            baseUrl: jest.fn(() => 'https://checkin.example.org'),
        },
    };
});

jest.mock('@/lib/membership/contract/zohoProvider', () => ({
    zohoSign: {
        getAccessToken: jest.fn(),
        createRequest: jest.fn(),
        submitRequest: jest.fn(),
        getEmbeddedSignUrl: jest.fn(),
        getRequestStatus: jest.fn(),
        recallRequest: jest.fn(),
    },
}));

jest.mock('@/lib/membership/contract/agreementDocument', () => {
    const actual = jest.requireActual('@/lib/membership/contract/agreementDocument');
    return { ...actual, loadCurrentAgreementVersion: jest.fn(), stampWatermark: jest.fn() };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const prisma = require('@/lib/prisma').default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { config } = require('@/lib/config');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { zohoSign } = require('@/lib/membership/contract/zohoProvider');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { loadCurrentAgreementVersion, stampWatermark, AgreementUnavailableError } = require('@/lib/membership/contract/agreementDocument');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { notifyReviewers, applyVolunteerFamilyStatus } = require('@/lib/membership/review');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { settleAfterEvent } = require('@/lib/membership/settleHouseholdBg');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { raiseDeniedHouseholdActivity } = require('@/lib/membership/householdStatus');
const minimumMock = jest.mocked(agreementMinimum);
const baselineMock = jest.mocked(agreementBaselineVersion);
const lockMock = jest.mocked(lockAgreementMinimum);

// resetAllMocks, NOT clearAllMocks: clear wipes recorded calls but KEEPS
// implementations, so a `mockResolvedValue` set in one test silently answers every
// later test in the file. Harmless only for as long as no later test exercises a
// path that reaches the same prisma method. Reset drops implementations too, so
// each test states the prisma responses it depends on and nothing else.
//
// The factory-level defaults below are re-established here, since reset clears
// those as well; $transaction runs its callback on the mock itself.
beforeEach(() => {
    jest.resetAllMocks();
    prisma.boardSettings.findUnique.mockResolvedValue(null); // signingMockActive: no dev override
    prisma.$queryRaw.mockResolvedValue([{ householdId: 7, status: 'NONE' }]); // the membership row lock
    prisma.orgMembershipProcess.findMany.mockResolvedValue([]); // no open re-sign to close
    minimumMock.mockResolvedValue(null); // no agreement version adopted
    baselineMock.mockResolvedValue(null);
    notifyReviewers.mockResolvedValue(undefined);
    applyVolunteerFamilyStatus.mockResolvedValue(undefined);
    config.zohoAvailable.mockReturnValue(true);
    config.zohoMockActive.mockReturnValue(true);
    config.isProd.mockReturnValue(false);
    config.baseUrl.mockReturnValue('https://checkin.example.org');
    prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
    currentAgreementVersion.mockResolvedValue(MEMBERSHIP_8);
});

describe('setZohoEnvelope', () => {
    it('not_found when the process does not exist', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue(null);
        await expect(setZohoEnvelope(1, 'req-1', 5)).rejects.toBeInstanceOf(ExternalError);
    });

    it('updates the envelope id, clears any stale action id, and writes an audit row', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ id: 1 });
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        prisma.orgMembershipProcess.findUniqueOrThrow.mockResolvedValue({ id: 1, zohoEnvelopeId: 'req-1', zohoActionId: null });

        const result = await setZohoEnvelope(1, 'req-1', 5);

        // zohoActionId is nulled so re-pointing the envelope can't leave the old
        // action paired with the new request — restores the claimable state.
        const call = prisma.orgMembershipProcess.updateMany.mock.calls[0][0];
        expect(call.data).toEqual({ zohoEnvelopeId: 'req-1', zohoActionId: null, zohoSignerPersonId: null });
        expect(call.where.id).toBe(1);
        expect(call.where.contractSignedAt).toBeNull();
        expect(call.where.status.in).not.toContain('ACTIVE');
        expect(call.where.status.in).not.toContain('ARCHIVED');
        expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ id: 1, zohoEnvelopeId: 'req-1', zohoActionId: null });
    });

    it('refuses a closed application and writes no audit row', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ id: 1, status: 'ACTIVE' });
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });

        await expect(setZohoEnvelope(1, 'req-1', 5)).rejects.toMatchObject({ code: 'wrong_phase' });
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });
});

describe('raiseDeniedClosedSignature', () => {
    it('raises a signature for a DENIED household\'s closed application, recording nothing', async () => {
        prisma.orgMembershipProcess.findFirst.mockResolvedValue({ id: 9, orgMembership: { householdId: 7 } });
        expect(await raiseDeniedClosedSignature('req-9')).toBe(true);
        expect(prisma.orgMembershipProcess.findFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: { zohoEnvelopeId: 'req-9', status: 'ARCHIVED', orgMembership: { status: 'DENIED' } },
        }));
        expect(raiseDeniedHouseholdActivity).toHaveBeenCalledWith(expect.objectContaining({ householdId: 7, processId: 9 }));
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('raises nothing for any other request', async () => {
        prisma.orgMembershipProcess.findFirst.mockResolvedValue(null);
        expect(await raiseDeniedClosedSignature('req-9')).toBe(false);
        expect(raiseDeniedHouseholdActivity).not.toHaveBeenCalled();
    });
});

describe('findProcessByEnvelope', () => {
    it('looks up the process by zohoEnvelopeId — archived never matches, blocked still does', async () => {
        prisma.orgMembershipProcess.findFirst.mockResolvedValue({ id: 9 });
        const result = await findProcessByEnvelope('req-9');
        expect(prisma.orgMembershipProcess.findFirst).toHaveBeenCalledWith({
            where: { zohoEnvelopeId: 'req-9', status: { in: expect.not.arrayContaining(['ARCHIVED']) } },
        });
        const where = prisma.orgMembershipProcess.findFirst.mock.calls[0][0].where;
        expect(where.status.in).toContain('BLOCKED');
        expect(where.status.in).toContain('PENDING_EXTERNAL_ACTION');
        expect(result).toEqual({ id: 9 });
    });
});

describe('advanceExternalIfComplete', () => {
    const readyProcess = {
        id: 20,
        orgMembershipId: 42,
        status: 'PENDING_EXTERNAL_ACTION',
        contractSignedAt: new Date(),
        bgConsentAt: null,
        bgClearedAt: null,
    };

    beforeEach(() => {
        prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
        prisma.orgMembership.findUnique.mockResolvedValue({ householdId: 7 });
        prisma.orgMembershipProcess.count.mockResolvedValue(1); // a lead's check is started
    });

    it('winner: applies the volunteer allowlist at the PENDING_PAYMENT transition; the check review pings reviewers, not this', async () => {
        const advanced = { ...readyProcess, status: 'PENDING_PAYMENT' };
        prisma.orgMembershipProcess.findUnique
            .mockResolvedValueOnce(readyProcess) // pre-tx eligibility read
            .mockResolvedValueOnce(advanced); // re-read inside the tx
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        const result = await advanceExternalIfComplete(20);

        // Allowlist matched now — the membership fee is read at PENDING_PAYMENT, before clearance.
        expect(applyVolunteerFamilyStatus).toHaveBeenCalledWith(prisma, 42, 7, { actorId: 0, actorSystem: 'system:membership-external-advance' });
        expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
        expect(notifyReviewers).not.toHaveBeenCalled();
        expect(result).toEqual(advanced);
    });

    it('winner with a prior valid check (bgClearedAt) still applies the allowlist but does not ping reviewers', async () => {
        const cleared = { ...readyProcess, bgClearedAt: new Date() };
        prisma.orgMembershipProcess.findUnique
            .mockResolvedValueOnce(cleared)
            .mockResolvedValueOnce({ ...cleared, status: 'PENDING_PAYMENT' });
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await advanceExternalIfComplete(20);

        expect(applyVolunteerFamilyStatus).toHaveBeenCalledWith(prisma, 42, 7, { actorId: 0, actorSystem: 'system:membership-external-advance' });
        expect(notifyReviewers).not.toHaveBeenCalled();
    });

    it('a DENIED household\'s application never advances: no write, no audit, no settle', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValueOnce(readyProcess);
        prisma.$queryRaw.mockResolvedValue([{ householdId: 7, status: 'DENIED' }]);

        expect(await advanceExternalIfComplete(20)).toEqual(readyProcess);

        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
        expect(settleAfterEvent).not.toHaveBeenCalled();
    });

    it('loser of the race (count 0): no allowlist match, no audit, no ping', async () => {
        prisma.orgMembershipProcess.findUnique
            .mockResolvedValueOnce(readyProcess)
            .mockResolvedValueOnce({ ...readyProcess, status: 'PENDING_PAYMENT' }); // post-tx re-read
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });

        await advanceExternalIfComplete(20);

        expect(applyVolunteerFamilyStatus).not.toHaveBeenCalled();
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
        expect(notifyReviewers).not.toHaveBeenCalled();
    });

    it('not yet eligible (contract unsigned): returns early without touching anything', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValueOnce({ ...readyProcess, contractSignedAt: null });

        await advanceExternalIfComplete(20);

        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        expect(applyVolunteerFamilyStatus).not.toHaveBeenCalled();
    });

    describe('check started, read from the people', () => {
        it("advances when a lead's review has the check started, with no bgClearedAt clause in the CAS", async () => {
            prisma.orgMembershipProcess.findUnique.mockResolvedValueOnce(readyProcess).mockResolvedValueOnce({ ...readyProcess, status: 'PENDING_PAYMENT' });
            prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

            await advanceExternalIfComplete(20);

            const where = prisma.orgMembershipProcess.count.mock.calls[0][0].where;
            expect(where.OR).toEqual([
                { bgConsentAt: { not: null }, subjectPerson: { householdId: 7, isHouseholdLead: true } },
                { requestedForHouseholdId: 7, subjectPersonId: null },
            ]);
            expect(prisma.orgMembershipProcess.updateMany.mock.calls[0][0].where).not.toHaveProperty('bgClearedAt');
            expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
        });

        it("stays put when no lead is started and no review waits to be named, whatever the application's own bgConsentAt", async () => {
            for (const bgConsentAt of [null, new Date()]) {
                prisma.orgMembershipProcess.findUnique.mockResolvedValueOnce({ ...readyProcess, bgConsentAt });
                prisma.orgMembershipProcess.count.mockResolvedValue(0);

                await advanceExternalIfComplete(20);

                expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
            }
        });
    });

    describe('a row already paid (an order recorded while it was blocked)', () => {
        const paidProcess = { ...readyProcess, paidAt: new Date() };

        it('goes to PENDING_BG_CLEARANCE uncleared, audits the paid advance and hands the household to settle', async () => {
            prisma.orgMembershipProcess.findUnique.mockResolvedValueOnce(paidProcess).mockResolvedValueOnce({ ...paidProcess, status: 'ACTIVE' });
            prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

            const result = await advanceExternalIfComplete(20);

            const call = prisma.orgMembershipProcess.updateMany.mock.calls[0][0];
            expect(call.where.paidAt).toEqual({ not: null });
            expect(call.data).toEqual({ status: 'PENDING_BG_CLEARANCE', stageEnteredAt: expect.any(Date), bgClearedAt: null });
            expect(prisma.auditLog.create.mock.calls[0][0].data.newData).toEqual({ status: 'PENDING_BG_CLEARANCE', paid: true, bgCleared: false });
            expect(settleAfterEvent).toHaveBeenCalledWith(7, expect.any(String), {}, expect.anything());
            expect(result).toEqual({ ...paidProcess, status: 'ACTIVE' });
        });

        it('a cleared paid row drops its stamp for settle to set again, and the audit row says so', async () => {
            const cleared = { ...paidProcess, bgClearedAt: new Date() };
            prisma.orgMembershipProcess.findUnique.mockResolvedValueOnce(cleared).mockResolvedValueOnce(cleared);
            prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

            await advanceExternalIfComplete(20);

            expect(prisma.orgMembershipProcess.updateMany.mock.calls[0][0].data.bgClearedAt).toBeNull();
            expect(prisma.auditLog.create.mock.calls[0][0].data.newData).toEqual({ status: 'PENDING_BG_CLEARANCE', paid: true, bgCleared: false });
            expect(settleAfterEvent).toHaveBeenCalledWith(7, expect.any(String), {}, expect.anything());
        });

        it('loser of the race: reads again once, then no audit and no settle', async () => {
            prisma.orgMembershipProcess.findUnique.mockResolvedValueOnce(paidProcess).mockResolvedValueOnce(paidProcess).mockResolvedValueOnce(paidProcess);
            prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });

            await advanceExternalIfComplete(20);

            expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledTimes(2);
            expect(prisma.auditLog.create).not.toHaveBeenCalled();
            expect(settleAfterEvent).not.toHaveBeenCalled();
        });

        it('a refund between the read and the CAS: the second read sends the row to PENDING_PAYMENT', async () => {
            const refunded = { ...paidProcess, paidAt: null };
            prisma.orgMembershipProcess.findUnique.mockResolvedValueOnce(paidProcess).mockResolvedValueOnce(refunded).mockResolvedValueOnce({ ...refunded, status: 'PENDING_PAYMENT' });
            prisma.orgMembershipProcess.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

            const result = await advanceExternalIfComplete(20);

            const retry = prisma.orgMembershipProcess.updateMany.mock.calls[1][0];
            expect(retry.where.paidAt).toBeNull();
            expect(retry.data.status).toBe('PENDING_PAYMENT');
            expect(settleAfterEvent).not.toHaveBeenCalled();
            expect(result).toEqual({ ...refunded, status: 'PENDING_PAYMENT' });
        });

    });

    it('an unpaid row goes to PENDING_PAYMENT, its CAS requires it still unpaid, and settle is not called', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValueOnce({ ...readyProcess, paidAt: null }).mockResolvedValueOnce({ ...readyProcess, status: 'PENDING_PAYMENT' });
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await advanceExternalIfComplete(20);

        const call = prisma.orgMembershipProcess.updateMany.mock.calls[0][0];
        expect(call.where.paidAt).toBeNull();
        expect(call.data).toEqual({ status: 'PENDING_PAYMENT', stageEnteredAt: expect.any(Date) });
        expect(settleAfterEvent).not.toHaveBeenCalled();
    });

    it('RENEWAL: the contract gate applies too — an unsigned renewal does not advance on its check alone', async () => {
        // A fresh agreement is signed every cycle (beginRenewal), so a renewal
        // with its check started but no signature must stay at PENDING_EXTERNAL_ACTION.
        prisma.orgMembershipProcess.findUnique.mockResolvedValueOnce({ ...readyProcess, kind: 'RENEWAL', contractSignedAt: null });

        await advanceExternalIfComplete(20);

        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        expect(applyVolunteerFamilyStatus).not.toHaveBeenCalled();
        expect(notifyReviewers).not.toHaveBeenCalled();
    });
});

describe('getOrCreateContractSigningUrl', () => {
    const pendingProcess = { id: 20, status: 'PENDING_EXTERNAL_ACTION', zohoEnvelopeId: null, zohoActionId: null };
    const leadUser = {
        id: 1,
        householdId: 7,
        isSysadmin: false,
        email: 'lead@example.com',
        name: 'Lead Person',
        isHouseholdLead: true,
        household: { orgMembership: { processes: [pendingProcess] } },
    };

    it('not_configured when Zoho is unavailable', async () => {
        config.zohoAvailable.mockReturnValue(false);
        await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({ code: 'not_configured' });
        expect(prisma.person.findUnique).not.toHaveBeenCalled();
    });

    it('not_found when the user does not exist', async () => {
        prisma.person.findUnique.mockResolvedValue(null);
        await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({ code: 'not_found' });
    });

    it('no_household when the user has no household', async () => {
        prisma.person.findUnique.mockResolvedValue({ ...leadUser, householdId: null });
        await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({ code: 'no_household' });
    });

    it.each([
        ['a member', false],
        ['a sysadmin', true],
    ])('not_lead when the caller is %s who is not a household lead', async (_label, isSysadmin) => {
        prisma.person.findUnique.mockResolvedValue({ ...leadUser, isHouseholdLead: false, isSysadmin });
        prisma.orgMembershipProcess.findFirst.mockResolvedValue(null); // no PERSON_AGREEMENT of their own
        await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({ code: 'not_lead' });
    });

    it('wrong_phase when there is no process awaiting external action', async () => {
        prisma.person.findUnique.mockResolvedValue({ ...leadUser, household: { orgMembership: { processes: [] } } });
        prisma.orgMembershipProcess.findFirst.mockResolvedValue(null);
        await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({ code: 'wrong_phase' });
    });

    // The one gate that opens. A non-lead still can't sign the HOUSEHOLD agreement
    // (the test above), but signs their own individual one — no lead role, and no household
    // application in flight, which is the normal state for an adult child in a settled
    // member household.
    it('a non-lead signs their OWN PERSON_AGREEMENT, bypassing the household lead gate', async () => {
        prisma.person.findUnique.mockResolvedValue({
            ...leadUser,
            isHouseholdLead: false,
            household: { orgMembership: { processes: [] } },
        });
        prisma.orgMembershipProcess.findFirst.mockResolvedValue({
            id: 55, kind: 'PERSON_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION',
            subjectPersonId: 1, zohoEnvelopeId: null, zohoActionId: null, contractSignedAt: null,
        });
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-own', actionId: 'act-own', documentId: 'doc-own' });
        zohoSign.submitRequest.mockResolvedValue(undefined);
        zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed-own');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        const url = await getOrCreateContractSigningUrl(1);

        expect(url).toBe('https://sign.example/embed-own');
        // Claimed against the person's OWN process, not a household one.
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: 55 }) }),
        );
    });

    it('an adult with no email cannot sign their own agreement; once one is on file the request goes to it', async () => {
        const adult = { ...leadUser, name: 'Adult Child', isHouseholdLead: false, household: { orgMembership: { processes: [] } } };
        prisma.orgMembershipProcess.findFirst.mockResolvedValue({
            id: 55, kind: 'PERSON_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION',
            subjectPersonId: 1, zohoEnvelopeId: null, zohoActionId: null, contractSignedAt: null,
        });
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-own', actionId: 'act-own', documentId: 'doc-own' });
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        prisma.person.findUnique.mockResolvedValue({ ...adult, email: null });
        await expect(getOrCreateContractSigningUrl(1)).rejects.toThrow('Your account has no email on file to sign with.');
        expect(zohoSign.createRequest).not.toHaveBeenCalled();

        prisma.person.findUnique.mockResolvedValue({ ...adult, email: 'adult@example.com' });
        await getOrCreateContractSigningUrl(1);
        expect(zohoSign.createRequest).toHaveBeenCalledWith(expect.objectContaining({ recipientEmail: 'adult@example.com', recipientName: 'Adult Child' }));
    });

    // A lead is checked FIRST, so a stray PERSON_AGREEMENT can never shadow the household
    // process and stall activation/renewal with no UI explanation.
    it('a household lead signs the HOUSEHOLD process even with an open PERSON_AGREEMENT', async () => {
        prisma.person.findUnique.mockResolvedValue(leadUser);
        prisma.orgMembershipProcess.findFirst.mockResolvedValue({ id: 55, kind: 'PERSON_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION' });
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-hh', actionId: 'act-hh', documentId: 'doc-hh' });
        zohoSign.submitRequest.mockResolvedValue(undefined);
        zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed-hh');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await getOrCreateContractSigningUrl(1);

        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: 20 }) }),
        );
    });

    it('mock mode: skips loadCurrentAgreementVersion/stampWatermark and creates + submits + embeds', async () => {
        prisma.person.findUnique.mockResolvedValue(leadUser);
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-1', actionId: 'act-1', documentId: 'doc-1' });
        zohoSign.submitRequest.mockResolvedValue(undefined);
        zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        const url = await getOrCreateContractSigningUrl(1);

        expect(loadCurrentAgreementVersion).not.toHaveBeenCalled();
        expect(stampWatermark).not.toHaveBeenCalled();
        expect(zohoSign.createRequest).toHaveBeenCalledTimes(1);
        expect(zohoSign.submitRequest).toHaveBeenCalledTimes(1);
        expect(zohoSign.submitRequest).toHaveBeenCalledWith(expect.objectContaining({ fieldSpecs: SIGN_FIELDS }));
        // Claimed for the caller BEFORE Zoho is called, then the ids stored under that claim.
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenNthCalledWith(1, {
            where: {
                id: 20,
                OR: [{ zohoEnvelopeId: null }, { zohoActionId: null }],
                AND: [{ OR: [{ zohoSignerPersonId: null }, { zohoClaimedAt: { lt: expect.any(Date) } }] }],
            },
            data: { zohoSignerPersonId: 1, zohoClaimedAt: expect.any(Date) },
        });
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenNthCalledWith(2, {
            where: { id: 20, zohoSignerPersonId: 1, zohoClaimedAt: expect.any(Date), ...openProcess.where },
            // The mock sends no PDF: the current version, no fingerprint.
            data: { zohoEnvelopeId: 'req-1', zohoActionId: 'act-1', agreementVersion: 8, agreementSha256: null, signatureSource: 'MOCK' },
        });
        expect(currentAgreementVersion).toHaveBeenCalledWith(prisma, 'MEMBERSHIP');
        expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
        expect(url).toBe('https://sign.example/embed');
    });

    it('mock mode with no adopted version leaves the row\'s version alone', async () => {
        prisma.person.findUnique.mockResolvedValue(leadUser);
        currentAgreementVersion.mockResolvedValue(null);
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-1', actionId: 'act-1', documentId: 'doc-1' });
        zohoSign.submitRequest.mockResolvedValue(undefined);
        zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await getOrCreateContractSigningUrl(1);

        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
            data: { zohoEnvelopeId: 'req-1', zohoActionId: 'act-1', agreementSha256: null, signatureSource: 'MOCK' },
        }));
    });

    it('real Zoho: sends the current version\'s file and records its number and the fingerprint of the bytes sent', async () => {
        config.zohoMockActive.mockReturnValue(false);
        config.isProd.mockReturnValue(true);
        prisma.person.findUnique.mockResolvedValue(leadUser);
        const pdf = Buffer.from('version-8-bytes');
        loadCurrentAgreementVersion.mockResolvedValue({ pdf, version: 8, lastPageNo: 1, pageWidth: 612, pageHeight: 792 });
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-1', actionId: 'act-1', documentId: 'doc-1' });
        zohoSign.submitRequest.mockResolvedValue(undefined);
        zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await getOrCreateContractSigningUrl(1);

        expect(loadCurrentAgreementVersion).toHaveBeenCalledWith('MEMBERSHIP');
        expect(stampWatermark).not.toHaveBeenCalled();
        expect(zohoSign.createRequest).toHaveBeenCalledWith(expect.objectContaining({ pdf }));
        const sent = { agreementVersion: 8, agreementSha256: createHash('sha256').update(pdf).digest('hex'), signatureSource: 'ZOHO' };
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
            data: { zohoEnvelopeId: 'req-1', zohoActionId: 'act-1', ...sent },
        }));
        expect(prisma.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ newData: expect.objectContaining(sent) }) });
    });

    it('a failed file check on the current version does not stop signing', async () => {
        config.zohoMockActive.mockReturnValue(false);
        config.isProd.mockReturnValue(true);
        prisma.person.findUnique.mockResolvedValue(leadUser);
        const failure = {
            source: 'agreement-file', resolvedAt: null,
            context: { document: 'MEMBERSHIP', version: 8, s3Key: MEMBERSHIP_8.s3Key, problem: 'changed', detail: 'no longer matches' },
        };
        prisma.integrationErrorLog.findFirst.mockResolvedValue(failure);
        prisma.integrationErrorLog.findMany.mockResolvedValue([failure]);
        prisma.integrationErrorLog.count.mockResolvedValue(1);
        const pdf = Buffer.from('version-8-bytes');
        loadCurrentAgreementVersion.mockResolvedValue({ pdf, version: 8, lastPageNo: 1, pageWidth: 612, pageHeight: 792 });
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-1', actionId: 'act-1', documentId: 'doc-1' });
        zohoSign.submitRequest.mockResolvedValue(undefined);
        zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await expect(getOrCreateContractSigningUrl(1)).resolves.toBe('https://sign.example/embed');

        expect(zohoSign.createRequest).toHaveBeenCalledWith(expect.objectContaining({ pdf }));
        expect(zohoSign.submitRequest).toHaveBeenCalledTimes(1);
        expect(zohoSign.getEmbeddedSignUrl).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-1', actionId: 'act-1' }));
        expect(prisma.integrationErrorLog.findFirst).not.toHaveBeenCalled();
        expect(prisma.integrationErrorLog.findMany).not.toHaveBeenCalled();
        expect(prisma.integrationErrorLog.count).not.toHaveBeenCalled();
    });

    it('already claimed ids → skips create/submit and goes straight to the embed URL', async () => {
        prisma.person.findUnique.mockResolvedValue({
            ...leadUser,
            household: { orgMembership: { processes: [{ ...pendingProcess, zohoEnvelopeId: 'req-existing', zohoActionId: 'act-existing' }] } },
        });
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.getRequestStatus.mockResolvedValue('in_progress');
        zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed-existing');

        const url = await getOrCreateContractSigningUrl(1);

        expect(zohoSign.createRequest).not.toHaveBeenCalled();
        expect(zohoSign.submitRequest).not.toHaveBeenCalled();
        expect(url).toBe('https://sign.example/embed-existing');
    });

    it('dead stored request (declined/expired) → clears the ids and creates a fresh one', async () => {
        prisma.person.findUnique.mockResolvedValue({
            ...leadUser,
            household: { orgMembership: { processes: [{ ...pendingProcess, zohoEnvelopeId: 'req-dead', zohoActionId: 'act-dead' }] } },
        });
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.getRequestStatus.mockResolvedValue('terminal');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-fresh', actionId: 'act-fresh', documentId: 'doc-fresh' });
        zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed-fresh');
        prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        const url = await getOrCreateContractSigningUrl(1);

        // The dead pair is forgotten (conditional on still pointing at it)…
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith({
            where: { id: 20, zohoEnvelopeId: 'req-dead', contractSignedAt: null },
            data: { zohoEnvelopeId: null, zohoActionId: null, zohoSignerPersonId: null },
        });
        // …and a fresh request is created and embedded.
        expect(zohoSign.createRequest).toHaveBeenCalledTimes(1);
        expect(zohoSign.getEmbeddedSignUrl).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-fresh', actionId: 'act-fresh' }));
        expect(url).toBe('https://sign.example/embed-fresh');
    });

    it('status check failure → falls back to embedding the stored request (best-effort)', async () => {
        prisma.person.findUnique.mockResolvedValue({
            ...leadUser,
            household: { orgMembership: { processes: [{ ...pendingProcess, zohoEnvelopeId: 'req-existing', zohoActionId: 'act-existing' }] } },
        });
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.getRequestStatus.mockRejectedValue(new Error('Zoho 503'));
        zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed-existing');

        const url = await getOrCreateContractSigningUrl(1);

        expect(zohoSign.createRequest).not.toHaveBeenCalled();
        expect(url).toBe('https://sign.example/embed-existing');
    });

    describe('a stored request Zoho reports completed', () => {
        const signedAtZoho = { ...pendingProcess, contractSignedAt: null, zohoEnvelopeId: 'req-signed', zohoActionId: 'act-signed', zohoSignerPersonId: 1 };

        beforeEach(() => {
            prisma.person.findUnique.mockResolvedValue({ ...leadUser, household: { orgMembership: { processes: [signedAtZoho] } } });
            prisma.orgMembershipProcess.findUnique.mockResolvedValue(signedAtZoho);
            prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
            prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
            zohoSign.getAccessToken.mockResolvedValue('token-1');
            zohoSign.getRequestStatus.mockResolvedValue('completed');
            zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed');
        });

        it('records the signature and mints no link', async () => {
            config.zohoMockActive.mockReturnValue(false);

            await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringMatching(/already been signed/) });

            expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({
                where: expect.objectContaining({ id: 20, contractSignedAt: null }),
                data: expect.objectContaining({ contractSignedAt: expect.any(Date) }),
            }));
            expect(zohoSign.getEmbeddedSignUrl).not.toHaveBeenCalled();
        });

        it('a request with no action id is recorded too, rather than paying for a second one', async () => {
            config.zohoMockActive.mockReturnValue(false);
            prisma.person.findUnique.mockResolvedValue({ ...leadUser, household: { orgMembership: { processes: [{ ...signedAtZoho, zohoActionId: null, zohoSignerPersonId: null }] } } });

            await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({ code: 'wrong_phase' });

            expect(zohoSign.createRequest).not.toHaveBeenCalled();
        });

        it('mock mode goes to the interstitial: the mock answers completed for every request', async () => {
            config.zohoMockActive.mockReturnValue(true);

            await expect(getOrCreateContractSigningUrl(1)).resolves.toBe('https://sign.example/embed');

            expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        });
    });

    it('non-mock mode: AgreementUnavailableError maps to an agreement_unavailable ExternalError', async () => {
        config.zohoMockActive.mockReturnValue(false);
        prisma.person.findUnique.mockResolvedValue(leadUser);
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        loadCurrentAgreementVersion.mockRejectedValue(new AgreementUnavailableError('no pdf yet'));
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 }); // wins the claim, then releases it

        await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({ code: 'agreement_unavailable' });
    });

    // ops-stg: CHECKIN_ENV=stg falls back to 'prod' (readCheckinEnv), so config.isProd()
    // alone would call ops-stg's signing flow "prod" and skip the watermark/prefix the
    // moment a real Zoho credential is ever wired to staging to rehearse signing —
    // producing a document indistinguishable from a binding prod agreement. isStaging()
    // must override isProd() here regardless.
    it('ops-stg (CHECKIN_ENV=stg, isProd()=true via the readCheckinEnv stg->prod fallback): watermark + [DEV TEST] prefix still applied', async () => {
        const prevStaging = process.env.CHECKIN_ENV;
        process.env.CHECKIN_ENV = 'stg';
        try {
            config.isProd.mockReturnValue(true); // the stg->'prod' fallback (readCheckinEnv)
            prisma.person.findUnique.mockResolvedValue(leadUser);
            zohoSign.getAccessToken.mockResolvedValue('token-1');
            const rawPdf = Buffer.from('raw-agreement');
            const watermarkedPdf = Buffer.from('watermarked-agreement');
            loadCurrentAgreementVersion.mockResolvedValue({ pdf: rawPdf, version: 8, lastPageNo: 1, pageWidth: 1, pageHeight: 1 });
            stampWatermark.mockResolvedValue(watermarkedPdf);
            zohoSign.createRequest.mockResolvedValue({ requestId: 'req-stg', actionId: 'act-stg', documentId: 'doc-stg' });
            zohoSign.submitRequest.mockResolvedValue(undefined);
            zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed-stg');
            prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 }); // wins the id claim

            await getOrCreateContractSigningUrl(1);

            expect(stampWatermark).toHaveBeenCalledWith(rawPdf, 'DEV TEST — NOT A LEGAL AGREEMENT');
            expect(zohoSign.createRequest).toHaveBeenCalledWith(
                expect.objectContaining({
                    pdf: watermarkedPdf,
                    requestName: expect.stringContaining('[DEV TEST — NOT BINDING] '),
                }),
            );
            // The fingerprint is of the watermarked bytes Zoho received, not the stored file.
            expect(prisma.orgMembershipProcess.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
                data: expect.objectContaining({ agreementSha256: createHash('sha256').update(watermarkedPdf).digest('hex') }),
            }));
        } finally {
            if (prevStaging === undefined) delete process.env.CHECKIN_ENV;
            else process.env.CHECKIN_ENV = prevStaging;
        }
    });

    // Zoho charges per request: a second lead never gets one while the first lead's is open.
    it("another lead's open request → signing_in_progress naming them, nothing created", async () => {
        prisma.person.findUnique
            .mockResolvedValueOnce({
                ...leadUser,
                household: { orgMembership: { processes: [{ ...pendingProcess, zohoEnvelopeId: 'req-a', zohoActionId: 'act-a', zohoSignerPersonId: 2 }] } },
            })
            .mockResolvedValueOnce({ name: 'Alex Lead', email: 'alex@example.com' });
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.getRequestStatus.mockResolvedValue('in_progress');

        await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({
            code: 'signing_in_progress',
            message: 'Alex Lead started signing. Ask Alex Lead to finish, or ask the board to reset the signing so you can sign.',
        });
        expect(zohoSign.createRequest).not.toHaveBeenCalled();
        expect(zohoSign.getEmbeddedSignUrl).not.toHaveBeenCalled();
    });

    it('lost the claim to another lead → signing_in_progress before any Zoho request is created', async () => {
        prisma.person.findUnique
            .mockResolvedValueOnce(leadUser)
            .mockResolvedValueOnce({ name: 'Alex Lead', email: 'alex@example.com' });
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ ...pendingProcess, zohoSignerPersonId: 2 });

        await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({ code: 'signing_in_progress' });
        expect(zohoSign.createRequest).not.toHaveBeenCalled();
        expect(zohoSign.getEmbeddedSignUrl).not.toHaveBeenCalled();
    });

    it('own concurrent click still creating → wait message, no second Zoho request', async () => {
        prisma.person.findUnique.mockResolvedValue(leadUser);
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ ...pendingProcess, zohoSignerPersonId: 1 });

        await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({ code: 'wrong_phase' });
        expect(zohoSign.createRequest).not.toHaveBeenCalled();
    });

    it('own concurrent click already created the request → opens that one, no second Zoho request', async () => {
        prisma.person.findUnique.mockResolvedValue(leadUser);
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed-first-click');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ ...pendingProcess, zohoSignerPersonId: 1, zohoEnvelopeId: 'req-first', zohoActionId: 'act-first' });

        await expect(getOrCreateContractSigningUrl(1)).resolves.toBe('https://sign.example/embed-first-click');
        expect(zohoSign.getEmbeddedSignUrl).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-first', actionId: 'act-first' }));
        expect(zohoSign.createRequest).not.toHaveBeenCalled();
    });

    it('a failed Zoho create releases the claim so the next click can retry', async () => {
        prisma.person.findUnique.mockResolvedValue(leadUser);
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        zohoSign.createRequest.mockRejectedValue(new Error('Zoho 500'));

        await expect(getOrCreateContractSigningUrl(1)).rejects.toThrow('Zoho 500');
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenLastCalledWith({
            where: { id: 20, zohoSignerPersonId: 1, zohoClaimedAt: expect.any(Date), OR: [{ zohoEnvelopeId: null }, { zohoActionId: null }] },
            data: { zohoSignerPersonId: null },
        });
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('storing the ids fails after the create → recalls the new request and releases the claim', async () => {
        prisma.person.findUnique.mockResolvedValue(leadUser);
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-1', actionId: 'act-1', documentId: 'doc-1' });
        zohoSign.submitRequest.mockResolvedValue(undefined);
        prisma.orgMembershipProcess.updateMany
            .mockResolvedValueOnce({ count: 1 })
            .mockRejectedValueOnce(new Error('db down'))
            .mockResolvedValueOnce({ count: 1 });

        await expect(getOrCreateContractSigningUrl(1)).rejects.toThrow('db down');

        expect(zohoSign.recallRequest).toHaveBeenCalledWith('token-1', 'req-1');
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenLastCalledWith({
            where: { id: 20, zohoSignerPersonId: 1, zohoClaimedAt: expect.any(Date), OR: [{ zohoEnvelopeId: null }, { zohoActionId: null }] },
            data: { zohoSignerPersonId: null },
        });
        expect(zohoSign.getEmbeddedSignUrl).not.toHaveBeenCalled();
    });

    it('the audit row for the stored ids fails → recalls the new request and releases the claim', async () => {
        prisma.person.findUnique.mockResolvedValue(leadUser);
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-1', actionId: 'act-1', documentId: 'doc-1' });
        zohoSign.submitRequest.mockResolvedValue(undefined);
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        prisma.auditLog.create.mockRejectedValue(new Error('audit write refused'));

        await expect(getOrCreateContractSigningUrl(1)).rejects.toThrow('audit write refused');

        expect(zohoSign.recallRequest).toHaveBeenCalledWith('token-1', 'req-1');
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenLastCalledWith({
            where: { id: 20, zohoSignerPersonId: 1, zohoClaimedAt: expect.any(Date), OR: [{ zohoEnvelopeId: null }, { zohoActionId: null }] },
            data: { zohoSignerPersonId: null },
        });
        expect(zohoSign.getEmbeddedSignUrl).not.toHaveBeenCalled();
    });

    it('a failed recall and release do not hide the store failure', async () => {
        prisma.person.findUnique.mockResolvedValue(leadUser);
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-1', actionId: 'act-1', documentId: 'doc-1' });
        zohoSign.submitRequest.mockResolvedValue(undefined);
        zohoSign.recallRequest.mockRejectedValue(new Error('Zoho 500'));
        prisma.orgMembershipProcess.updateMany
            .mockResolvedValueOnce({ count: 1 })
            .mockRejectedValueOnce(new Error('db down'))
            .mockRejectedValueOnce(new Error('db still down'));

        const consoleError = jest.spyOn(console, 'error').mockImplementation();

        await expect(getOrCreateContractSigningUrl(1)).rejects.toThrow('db down');

        expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('Could not recall unstored Zoho request req-1'));
        expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('Could not release signing claim'));
        consoleError.mockRestore();
    });

    it.each([[9, false], [8, true]])('sent at version 8 with the minimum now %i → stored: %s', async (minimum, kept) => {
        prisma.person.findUnique.mockResolvedValue(leadUser);
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-1', actionId: 'act-1', documentId: 'doc-1' });
        zohoSign.getEmbeddedSignUrl.mockResolvedValue('https://sign.example/embed');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        minimumMock.mockResolvedValue(minimum);

        const signing = getOrCreateContractSigningUrl(1);
        if (kept) await expect(signing).resolves.toBe('https://sign.example/embed');
        else await expect(signing).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('Please try again') });

        // The lock comes before the read of the minimum it holds still.
        expect(lockMock).toHaveBeenCalledWith(prisma, 'MEMBERSHIP');
        expect(lockMock.mock.invocationCallOrder[0]).toBeLessThan(minimumMock.mock.invocationCallOrder[0]);
        expect(zohoSign.recallRequest.mock.calls).toEqual(kept ? [] : [['token-1', 'req-1']]);
        expect(prisma.auditLog.create).toHaveBeenCalledTimes(kept ? 1 : 0);
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
            data: kept ? expect.objectContaining({ zohoEnvelopeId: 'req-1', agreementVersion: 8 }) : { zohoSignerPersonId: null },
        }));
    });

    it('the claim was lost during the create → recalls the new request and embeds nothing', async () => {
        prisma.person.findUnique.mockResolvedValue(leadUser);
        zohoSign.getAccessToken.mockResolvedValue('token-1');
        zohoSign.createRequest.mockResolvedValue({ requestId: 'req-1', actionId: 'act-1', documentId: 'doc-1' });
        zohoSign.submitRequest.mockResolvedValue(undefined);
        prisma.orgMembershipProcess.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

        await expect(getOrCreateContractSigningUrl(1)).rejects.toMatchObject({ code: 'wrong_phase' });

        expect(zohoSign.recallRequest).toHaveBeenCalledWith('token-1', 'req-1');
        expect(zohoSign.getEmbeddedSignUrl).not.toHaveBeenCalled();
    });
});

describe('markContractSigned', () => {
    it('PERSON_AGREEMENT: the CAS also requires PENDING_EXTERNAL_ACTION, so an archived agreement never flips ACTIVE', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ id: 55, kind: 'PERSON_AGREEMENT', status: 'ARCHIVED' });
        prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });

        await markContractSigned(55);

        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 55, contractSignedAt: null, status: 'PENDING_EXTERNAL_ACTION' },
        }));
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('MEMBERSHIP_RESIGN settles on the signature alone, without locking or advancing the application', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ id: 56, kind: 'MEMBERSHIP_RESIGN', status: 'PENDING_EXTERNAL_ACTION', orgMembershipId: 4 });
        prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await markContractSigned(56, 9);

        expect(prisma.$queryRaw).not.toHaveBeenCalled();
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith({
            where: { id: 56, contractSignedAt: null, status: 'PENDING_EXTERNAL_ACTION' },
            data: { contractSignedAt: expect.any(Date), status: 'ACTIVE', stageEnteredAt: expect.any(Date) },
        });
        expect(prisma.orgMembershipProcess.findMany).not.toHaveBeenCalled();
    });

    it("a household application's signature closes the household's open re-sign", async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ id: 20, kind: 'RENEWAL', status: 'PENDING_EXTERNAL_ACTION', orgMembershipId: 4 });
        prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
        prisma.$queryRaw.mockResolvedValue([{ householdId: 3, status: 'ACTIVE' }]);
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        prisma.orgMembershipProcess.findMany.mockResolvedValueOnce([{ id: 57, zohoEnvelopeId: null }]);

        await markContractSigned(20, 9);

        expect(prisma.orgMembershipProcess.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { orgMembershipId: 4, kind: 'MEMBERSHIP_RESIGN', contractSignedAt: null, status: 'PENDING_EXTERNAL_ACTION' },
        }));
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith({
            where: { id: 57, contractSignedAt: null, status: 'PENDING_EXTERNAL_ACTION' },
            data: { status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', stageEnteredAt: expect.any(Date), archivedAt: expect.any(Date) },
        });
        expect(prisma.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ affectedEntityId: 57, newData: expect.objectContaining({ status: 'ARCHIVED' }) }) });
    });

    it("recalls the Zoho request of a re-sign it closed, and not of one signed meanwhile", async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ id: 20, kind: 'RENEWAL', status: 'PENDING_EXTERNAL_ACTION', orgMembershipId: 4 });
        prisma.$queryRaw.mockResolvedValue([{ householdId: 3, status: 'ACTIVE' }]);
        prisma.orgMembershipProcess.findMany.mockResolvedValueOnce([{ id: 57, zohoEnvelopeId: 'req-57' }, { id: 58, zohoEnvelopeId: 'req-58' }]);
        prisma.orgMembershipProcess.updateMany
            .mockResolvedValueOnce({ count: 1 }) // the application's signature
            .mockResolvedValueOnce({ count: 1 }) // re-sign 57 closed
            .mockResolvedValueOnce({ count: 0 }); // re-sign 58 already signed
        zohoSign.getAccessToken.mockResolvedValue('token-1');

        await markContractSigned(20, 9);

        expect(zohoSign.recallRequest.mock.calls).toEqual([['token-1', 'req-57']]);
    });

    it("a household application's signature below the minimum leaves the open re-sign", async () => {
        minimumMock.mockResolvedValue(8);
        baselineMock.mockResolvedValue(7);
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ id: 20, kind: 'RENEWAL', status: 'PENDING_EXTERNAL_ACTION', orgMembershipId: 4, agreementVersion: null });
        prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
        prisma.$queryRaw.mockResolvedValue([{ householdId: 3, status: 'ACTIVE' }]);
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await markContractSigned(20, 9);

        expect(prisma.orgMembershipProcess.findMany).not.toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ kind: 'MEMBERSHIP_RESIGN' }),
        }));
    });

    it("a household application's signature at the minimum closes the open re-sign", async () => {
        minimumMock.mockResolvedValue(8);
        baselineMock.mockResolvedValue(7);
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ id: 20, kind: 'RENEWAL', status: 'PENDING_EXTERNAL_ACTION', orgMembershipId: 4, agreementVersion: 8 });
        prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
        prisma.$queryRaw.mockResolvedValue([{ householdId: 3, status: 'ACTIVE' }]);
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await markContractSigned(20, 9);

        expect(prisma.orgMembershipProcess.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ kind: 'MEMBERSHIP_RESIGN' }),
        }));
    });

    // The request's addressee may never have signed; the record must not name them.
    it('a board-recorded signature clears the signer and records the current version; a Zoho one keeps both', async () => {
        prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ id: 20, kind: 'INITIAL', status: 'PENDING_EXTERNAL_ACTION', zohoSignerPersonId: 2 });

        await markContractSigned(20, 9, true);
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: { contractSignedAt: expect.any(Date), zohoSignerPersonId: null, signatureSource: 'BOARD_RECORDED', agreementSha256: null, agreementVersion: 8 },
        }));
        expect(currentAgreementVersion).toHaveBeenCalledWith(prisma, 'MEMBERSHIP');
        expect(prisma.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            newData: { contractSignedAt: true, zohoSignerPersonId: null, signatureSource: 'BOARD_RECORDED', agreementSha256: null, agreementVersion: 8 },
        }) });

        prisma.orgMembershipProcess.updateMany.mockClear();
        await markContractSigned(20);
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: { contractSignedAt: expect.any(Date) },
        }));
    });
});

describe('markContractSigned — a DENIED household', () => {
    const app = { id: 20, kind: 'INITIAL', status: 'PENDING_EXTERNAL_ACTION', orgMembershipId: 42, paidAt: new Date(), contractSignedAt: null };

    beforeEach(() => {
        prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
        prisma.$queryRaw.mockResolvedValue([{ householdId: 7, status: 'DENIED' }]);
        prisma.orgMembershipProcess.findUnique.mockResolvedValue(app);
    });

    it('a late Zoho signature records nothing and is raised for the board', async () => {
        expect(await markContractSigned(20)).toEqual(app);
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
        expect(settleAfterEvent).not.toHaveBeenCalled();
        expect(raiseDeniedHouseholdActivity).toHaveBeenCalledWith(expect.objectContaining({ householdId: 7, processId: 20 }));
    });

    it('a board-recorded signature is refused with the reason, recording nothing', async () => {
        await expect(markContractSigned(20, 9, true)).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('Restore the household') });
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        expect(raiseDeniedHouseholdActivity).not.toHaveBeenCalled();
    });
});

describe('resetSigning', () => {
    const open = { id: 20, status: 'PENDING_EXTERNAL_ACTION', contractSignedAt: null, zohoEnvelopeId: 'req-a', zohoActionId: 'act-a', zohoSignerPersonId: 2 };

    beforeEach(() => {
        prisma.$transaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
        zohoSign.getAccessToken.mockResolvedValue('token-1');
    });

    it('recalls the Zoho request, clears ids + signer, and audits the reason', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue(open);
        zohoSign.recallRequest.mockResolvedValue(undefined);
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await resetSigning(20, 9, 'Alex is travelling');

        expect(zohoSign.recallRequest).toHaveBeenCalledWith('token-1', 'req-a');
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith({
            where: { id: 20, zohoEnvelopeId: 'req-a', zohoSignerPersonId: 2, contractSignedAt: null },
            data: { zohoEnvelopeId: null, zohoActionId: null, zohoSignerPersonId: null },
        });
        expect(prisma.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            actorId: 9,
            oldData: { zohoEnvelopeId: 'req-a', zohoActionId: 'act-a', zohoSignerPersonId: 2 },
            newData: expect.objectContaining({ resetSigningReason: 'Alex is travelling' }),
        }) });
    });

    it('a request Zoho already considers dead still resets', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue(open);
        zohoSign.recallRequest.mockRejectedValue(new Error('already recalled'));
        zohoSign.getRequestStatus.mockResolvedValue('terminal');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await resetSigning(20, 9, 'expired');

        expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
    });

    it('a request signed in Zoho is not reset: the signature is recorded instead', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue(open);
        zohoSign.recallRequest.mockRejectedValue(new Error('cannot recall'));
        zohoSign.getRequestStatus.mockResolvedValue('completed');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await expect(resetSigning(20, 9, 'x')).rejects.toMatchObject({ code: 'wrong_phase' });

        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledTimes(1);
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ id: 20, contractSignedAt: null }),
            data: { contractSignedAt: expect.any(Date) },
        }));
    });

    it('a refused recall of a request that is still live fails the reset and keeps the request', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue(open);
        const refused = new Error('Zoho recallRequest failed (HTTP 400, Zoho code 4003)');
        zohoSign.recallRequest.mockRejectedValue(refused);
        zohoSign.getRequestStatus.mockResolvedValue('in_progress');

        await expect(resetSigning(20, 9, 'x')).rejects.toBe(refused);

        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('clears a claim whose create never finished, without calling Zoho', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ ...open, zohoEnvelopeId: null, zohoActionId: null });
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });

        await resetSigning(20, 9, 'stuck');

        expect(zohoSign.recallRequest).not.toHaveBeenCalled();
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 20, zohoEnvelopeId: null, zohoSignerPersonId: 2, contractSignedAt: null },
        }));
    });

    it('wrong_phase when already signed or nothing is open — Zoho is never called', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ ...open, contractSignedAt: new Date() });
        await expect(resetSigning(20, 9, 'x')).rejects.toMatchObject({ code: 'wrong_phase' });
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ ...open, zohoEnvelopeId: null, zohoSignerPersonId: null });
        await expect(resetSigning(20, 9, 'x')).rejects.toMatchObject({ code: 'wrong_phase' });
        expect(zohoSign.recallRequest).not.toHaveBeenCalled();
    });
});

describe('pickUpMissedSignature', () => {
    const closedWhileSigned = { id: 7, contractSignedAt: null, zohoEnvelopeId: 'req-7' };

    it('asks Zoho nothing and writes nothing while the signing mock is active', async () => {
        await pickUpMissedSignature(closedWhileSigned);
        expect(zohoSign.getAccessToken).not.toHaveBeenCalled();
        expect(zohoSign.getRequestStatus).not.toHaveBeenCalled();
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('asks Zoho when the mock is off', async () => {
        config.zohoMockActive.mockReturnValue(false);
        zohoSign.getAccessToken.mockResolvedValue('token');
        zohoSign.getRequestStatus.mockResolvedValue('inprogress');
        await pickUpMissedSignature(closedWhileSigned);
        expect(zohoSign.getRequestStatus).toHaveBeenCalledWith('token', 'req-7');
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });
});

describe('closeEndedPersonAgreement', () => {
    const ended = { id: 55, zohoEnvelopeId: 'req-55', membershipYear: 2025 };
    const archivedIt = expect.objectContaining({ data: expect.objectContaining({ status: 'ARCHIVED' }) });

    beforeEach(() => {
        config.zohoMockActive.mockReturnValue(false);
        zohoSign.getAccessToken.mockResolvedValue('token');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
    });

    it('recalls a live request before closing, so nobody can sign it afterwards', async () => {
        zohoSign.getRequestStatus.mockResolvedValue('in_progress');
        await expect(closeEndedPersonAgreement(ended)).resolves.toBe('closed');
        expect(zohoSign.recallRequest).toHaveBeenCalledWith('token', 'req-55');
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith(archivedIt);
        expect(zohoSign.recallRequest.mock.invocationCallOrder[0]).toBeLessThan(prisma.orgMembershipProcess.updateMany.mock.invocationCallOrder[0]);
        expect(prisma.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            affectedEntityId: 55,
            newData: { status: 'ARCHIVED', membershipYear: 2025, reason: 'closed unsigned at the end of 2025-2026' },
        }) });
    });

    it('records a signature Zoho already holds instead of closing over it', async () => {
        zohoSign.getRequestStatus.mockResolvedValue('completed');
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ id: 55, kind: 'PERSON_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION' });
        await expect(closeEndedPersonAgreement(ended)).resolves.toBe('signed');
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledTimes(1);
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'ACTIVE', contractSignedAt: expect.any(Date) }),
        }));
        expect(zohoSign.recallRequest).not.toHaveBeenCalled();
    });

    it('closes without a recall when Zoho already considers the request dead', async () => {
        zohoSign.getRequestStatus.mockResolvedValue('terminal');
        await expect(closeEndedPersonAgreement(ended)).resolves.toBe('closed');
        expect(zohoSign.recallRequest).not.toHaveBeenCalled();
    });

    it('leaves the agreement open when Zoho cannot answer or the recall fails', async () => {
        zohoSign.getRequestStatus.mockRejectedValueOnce(new Error('Zoho is down'));
        await expect(closeEndedPersonAgreement(ended)).rejects.toThrow('Zoho is down');
        zohoSign.getRequestStatus.mockResolvedValue('in_progress');
        zohoSign.recallRequest.mockRejectedValue(new Error('recall refused'));
        await expect(closeEndedPersonAgreement(ended)).rejects.toThrow('recall refused');
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('writes no audit row when the agreement was signed or changed meanwhile', async () => {
        zohoSign.getRequestStatus.mockResolvedValue('terminal');
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });
        await expect(closeEndedPersonAgreement(ended)).resolves.toBe('unchanged');
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });
});
