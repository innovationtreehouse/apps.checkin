/**
 * @jest-environment node
 */
import prisma from '@/lib/prisma';
import { archiveApplication, closeHouseholdApplications, unarchiveApplication } from '@/lib/membership/archive';
import { personActor } from '@/lib/auditActor';
import type { TxClient } from '@/lib/db-client';
import type { OrgMembershipProcess } from '@/generated/prisma/client';
import { settleAfterEvent } from '@/lib/membership/settleHouseholdBg';
import { pickUpMissedSignature } from '@/lib/membership/external';
import { reviewHouseholds, throwIfMoved } from '@/lib/membership/review';
import { hasHouseholdConflict } from '@/lib/conflictOfInterest';
import { reviewHoldsRejection } from '@/lib/membership/checkStanding';
import { refreshCheckGates } from '@/lib/membership/checkGate';
import { lockAndFindDeniedHousehold } from '@/lib/membership/householdStatus';

const tx = {
    $queryRaw: jest.fn(),
    boardSettings: { findUnique: jest.fn() },
    orgMembership: { findUnique: jest.fn() },
    person: { findUnique: jest.fn() },
    orgMembershipProcess: { findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    auditLog: { create: jest.fn(), findFirst: jest.fn() },
};

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        orgMembershipProcess: { findUnique: jest.fn() },
        $transaction: jest.fn(),
    },
}));
jest.mock('@/lib/membership/review', () => ({
    ...jest.requireActual('@/lib/membership/review'),
    applicantHousehold: jest.fn().mockResolvedValue(5),
    reviewHouseholds: jest.fn().mockResolvedValue([5]),
    throwIfMoved: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/membership/settleHouseholdBg', () => ({ settleAfterEvent: jest.fn().mockResolvedValue([]) }));
jest.mock('@/lib/logger', () => ({ ...jest.requireActual('@/lib/logger'), logBackendError: jest.fn() }));
jest.mock('@/lib/conflictOfInterest', () => ({ hasHouseholdConflict: jest.fn().mockResolvedValue(false) }));
jest.mock('@/lib/membership/checkStanding', () => ({ reviewHoldsRejection: jest.fn().mockResolvedValue(false) }));
jest.mock('@/lib/membership/checkGate', () => ({ refreshCheckGates: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/membership/householdStatus', () => ({ lockAndFindDeniedHousehold: jest.fn().mockResolvedValue(null) }));
jest.mock('@/lib/membership/external', () => ({
    advanceExternalIfComplete: jest.fn().mockResolvedValue(null),
    pickUpMissedSignature: jest.fn().mockResolvedValue(undefined),
}));

const findUnique = jest.mocked(prisma.orgMembershipProcess.findUnique);
jest.mocked(prisma.$transaction).mockImplementation(((cb: (t: typeof tx) => unknown) => cb(tx)) as unknown as typeof prisma.$transaction);

/** The actor clears the bar on the read before the transaction, then has joined the household by the re-check under its lock. */
function actorJoinsBeforeTheLock() {
    jest.mocked(hasHouseholdConflict).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
}

/** Whether a Household row was locked before the conflict check ran on the transaction client. */
function householdLockedBeforeRecheck() {
    const lock = tx.$queryRaw.mock.invocationCallOrder[tx.$queryRaw.mock.calls.findIndex(([sql]) => String(sql).includes('"Household"'))];
    const recheck = jest.mocked(hasHouseholdConflict).mock.calls.findIndex(([db]) => (db as unknown) === tx);
    return lock !== undefined && recheck !== -1 && lock < jest.mocked(hasHouseholdConflict).mock.invocationCallOrder[recheck];
}

/** A check review whose subject (3) was in household 5 when read, and is in household 8 under the lock. */
const movedReview = { kind: 'PERSON_BG', orgMembershipId: null, subjectPersonId: 3, requestedForHouseholdId: 7 } as const;
function subjectMovesBeforeTheLock() {
    jest.mocked(reviewHouseholds).mockResolvedValue([5, 7]);
    jest.mocked(throwIfMoved).mockImplementationOnce(jest.requireActual('@/lib/membership/review').throwIfMoved);
    tx.person.findUnique.mockResolvedValue({ householdId: 8 });
}

function row(over: Partial<OrgMembershipProcess>): OrgMembershipProcess {
    return { id: 1, kind: 'INITIAL', status: 'PENDING_PAYMENT', orgMembershipId: 9, subjectPersonId: null, paidAt: null, archivedFromStatus: null, ...over } as OrgMembershipProcess;
}

describe('closeHouseholdApplications', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
    });
    const client = tx as unknown as TxClient;
    const paid = new Date('2026-11-01');
    const open = [
        { id: 1, status: 'INTAKE', paidAt: null },
        { id: 2, status: 'PENDING_EXTERNAL_ACTION', paidAt: null },
        { id: 3, status: 'PENDING_PAYMENT', paidAt: null },
        { id: 4, status: 'BLOCKED', paidAt: null },
        { id: 5, status: 'PENDING_BG_CLEARANCE', paidAt: paid },
    ] as const;

    it('a denial closes every unpaid application, BLOCKED included, from the step it held, and leaves a paid one open', async () => {
        await closeHouseholdApplications(client, [...open], personActor(2), 'deny');
        const closed = tx.orgMembershipProcess.updateMany.mock.calls.map(([arg]) => arg);
        expect(closed.map((c) => c.where.id)).toEqual([1, 2, 3, 4]);
        for (const c of closed) {
            expect(c.where.paidAt).toBeNull();
            expect(c.data).toMatchObject({ status: 'ARCHIVED', archivedFromStatus: c.where.status });
        }
        expect(tx.auditLog.create).toHaveBeenCalledTimes(4);
        expect(tx.auditLog.create.mock.calls[3][0].data.newData).toEqual({ status: 'ARCHIVED', reason: 'household denied' });
    });

    it('an archive refuses while an application has a payment recorded, closing nothing', async () => {
        await expect(closeHouseholdApplications(client, [...open], personActor(2), 'archive')).rejects.toMatchObject({ code: 'wrong_phase' });
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('a denial never refuses: it closes an unpaid clearance wait too', async () => {
        await closeHouseholdApplications(client, [{ id: 6, status: 'PENDING_BG_CLEARANCE', paidAt: null }], personActor(2), 'deny');
        expect(tx.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ id: 6, paidAt: null }),
            data: expect.objectContaining({ status: 'ARCHIVED', archivedFromStatus: 'PENDING_BG_CLEARANCE' }),
        }));
    });

    it('an archive refuses an unpaid clearance wait, closing nothing', async () => {
        await expect(closeHouseholdApplications(client, [open[0], { id: 6, status: 'PENDING_BG_CLEARANCE', paidAt: null }], personActor(2), 'archive')).rejects.toMatchObject({ code: 'wrong_phase' });
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('an archive closes every unpaid application with its own reason', async () => {
        await closeHouseholdApplications(client, open.slice(0, 4), personActor(2), 'archive');
        expect(tx.orgMembershipProcess.updateMany).toHaveBeenCalledTimes(4);
        expect(tx.auditLog.create.mock.calls[0][0].data.newData).toEqual({ status: 'ARCHIVED', reason: 'household archived' });
    });
});

describe('archiveApplication (Close application)', () => {
    beforeEach(() => jest.clearAllMocks());

    it.each([
        ['paid', { status: 'PENDING_PAYMENT', paidAt: new Date() }],
        ['BLOCKED', { status: 'BLOCKED' }],
        ['PENDING_BG_CLEARANCE', { status: 'PENDING_BG_CLEARANCE', paidAt: new Date() }],
        ['ACTIVE', { status: 'ACTIVE' }],
    ] as const)('refuses a %s application without writing', async (_label, over) => {
        findUnique.mockResolvedValue(row(over));
        await expect(archiveApplication(1, 2)).rejects.toMatchObject({ code: 'wrong_phase' });
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('CASes on the status it read and on paidAt null', async () => {
        findUnique.mockResolvedValue(row({ status: 'INTAKE' }));
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        await archiveApplication(1, 2);
        expect(tx.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 1, status: 'INTAKE', paidAt: null },
        }));
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    });

    it('loses to a payment that lands between the read and the write: refuses, no audit row', async () => {
        findUnique.mockResolvedValue(row({ status: 'PENDING_PAYMENT' }));
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });
        tx.orgMembershipProcess.findUnique.mockResolvedValue({ status: 'PENDING_BG_CLEARANCE' });
        await expect(archiveApplication(1, 2)).rejects.toMatchObject({ code: 'wrong_phase' });
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it('refuses an actor who joined the household after the first check, under the household lock, writing nothing', async () => {
        findUnique.mockResolvedValue(row({ status: 'INTAKE' }));
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        actorJoinsBeforeTheLock();
        await expect(archiveApplication(1, 2)).rejects.toMatchObject({ code: 'same_household_applicant' });
        expect(householdLockedBeforeRecheck()).toBe(true);
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(settleAfterEvent).not.toHaveBeenCalled();
    });

    it('loses to a concurrent close of the same application: succeeds as a no-op, no second audit row', async () => {
        findUnique.mockResolvedValue(row({ status: 'PENDING_PAYMENT' }));
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });
        tx.orgMembershipProcess.findUnique.mockResolvedValue({ status: 'ARCHIVED' });
        await expect(archiveApplication(1, 2)).resolves.toEqual({ status: 'ARCHIVED' });
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(settleAfterEvent).not.toHaveBeenCalled();
    });

    describe('a check review', () => {
        const review = row({ kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW', orgMembershipId: null, subjectPersonId: null, requestedForHouseholdId: 7 });
        afterEach(() => {
            jest.mocked(reviewHouseholds).mockResolvedValue([5]);
            jest.mocked(hasHouseholdConflict).mockResolvedValue(false);
            tx.person.findUnique.mockReset();
        });

        it('settles every household the review touches once the close commits, as Dismiss does', async () => {
            findUnique.mockResolvedValue(review);
            jest.mocked(reviewHouseholds).mockResolvedValue([5, 7]);
            tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
            await archiveApplication(1, 2);
            expect(settleAfterEvent).toHaveBeenCalledTimes(2);
            expect(settleAfterEvent).toHaveBeenCalledWith(5, 'close', {}, { processId: 1 });
            expect(settleAfterEvent).toHaveBeenCalledWith(7, 'close', {}, { processId: 1 });
        });

        it('locks the membership rows of every household it touches before their household rows, and refreshes their gates', async () => {
            findUnique.mockResolvedValue(review);
            jest.mocked(reviewHouseholds).mockResolvedValue([5, 7]);
            tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
            await archiveApplication(1, 2);
            expect(lockAndFindDeniedHousehold).toHaveBeenCalledWith(tx, [5, 7]);
            const householdLock = tx.$queryRaw.mock.calls.findIndex(([sql]) => String(sql).includes('"Household"'));
            expect(jest.mocked(lockAndFindDeniedHousehold).mock.invocationCallOrder[0]).toBeLessThan(tx.$queryRaw.mock.invocationCallOrder[householdLock]);
            expect(refreshCheckGates).toHaveBeenCalledWith(tx, [5, 7]);
        });

        it('refuses an actor in the household the review was requested for, not only the applicant household', async () => {
            findUnique.mockResolvedValue(review);
            jest.mocked(reviewHouseholds).mockResolvedValue([5, 7]);
            jest.mocked(hasHouseholdConflict).mockImplementation(async (_db, _actor, householdId) => householdId === 7);
            await expect(archiveApplication(1, 2)).rejects.toMatchObject({ code: 'same_household_applicant', message: expect.stringContaining('check review of someone in your own household') });
            expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
            expect(settleAfterEvent).not.toHaveBeenCalled();
        });

        it('refuses a review that came to hold a rejection after the read, re-checked under the process lock, writing nothing', async () => {
            findUnique.mockResolvedValue(review);
            jest.mocked(reviewHoldsRejection).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
            tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
            await expect(archiveApplication(1, 2)).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('still carries a rejection') });
            const lock = tx.$queryRaw.mock.calls.findIndex(([sql]) => String(sql).includes('"OrgMembershipProcess"'));
            expect(lock).not.toBe(-1);
            expect(jest.mocked(reviewHoldsRejection)).toHaveBeenLastCalledWith(tx, 1);
            expect(tx.$queryRaw.mock.invocationCallOrder[lock]).toBeLessThan(jest.mocked(reviewHoldsRejection).mock.invocationCallOrder[1]);
            expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
            expect(tx.auditLog.create).not.toHaveBeenCalled();
            expect(settleAfterEvent).not.toHaveBeenCalled();
        });

        it('refuses a review whose subject moved household before the lock, writing nothing', async () => {
            findUnique.mockResolvedValue(row({ ...movedReview, status: 'PENDING_BG_REVIEW' }));
            subjectMovesBeforeTheLock();
            await expect(archiveApplication(1, 2)).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('changed while it was being reviewed') });
            expect(tx.person.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 3 } }));
            expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
            expect(tx.auditLog.create).not.toHaveBeenCalled();
            expect(settleAfterEvent).not.toHaveBeenCalled();
        });
    });
});

describe('closeHouseholdApplications, concurrent change', () => {
    beforeEach(() => jest.clearAllMocks());

    it('refuses when an application changed after it was read, after closing the ones before it', async () => {
        tx.orgMembershipProcess.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
        const open = [
            { id: 1, status: 'PENDING_PAYMENT' as const, paidAt: null },
            { id: 2, status: 'INTAKE' as const, paidAt: null },
        ];
        await expect(closeHouseholdApplications(tx as unknown as TxClient, open, personActor(3), 'deny'))
            .rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('changed while you were acting on it') });
        expect(tx.orgMembershipProcess.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
            where: { id: 2, status: 'INTAKE', paidAt: null },
        }));
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    });
});

describe('unarchiveApplication (Reopen)', () => {
    beforeEach(() => jest.clearAllMocks());

    it('refuses a joining application once the household is ACTIVE', async () => {
        findUnique.mockResolvedValue(row({ status: 'ARCHIVED', archivedFromStatus: 'INTAKE' }));
        tx.orgMembership.findUnique.mockResolvedValue({ status: 'ACTIVE' });
        await expect(unarchiveApplication(1, 2)).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringMatching(/already an active Treehouse Member/) });
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('still reopens a renewal on an ACTIVE household', async () => {
        findUnique.mockResolvedValue(row({ kind: 'RENEWAL', status: 'ARCHIVED', archivedFromStatus: 'PENDING_RENEWAL' }));
        tx.orgMembership.findUnique.mockResolvedValue({ status: 'ACTIVE' });
        tx.orgMembershipProcess.findFirst.mockResolvedValue(null);
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        await expect(unarchiveApplication(1, 2)).resolves.toEqual({ status: 'PENDING_RENEWAL' });
        // Reopen settles the household on its people's check standing.
        expect(settleAfterEvent).toHaveBeenCalledWith(5, expect.any(String), {}, expect.anything());
    });

    it('a BLOCKED application a denial closed reopens BLOCKED once the household is restored', async () => {
        findUnique.mockResolvedValue(row({ status: 'ARCHIVED', archivedFromStatus: 'BLOCKED' }));
        tx.orgMembership.findUnique.mockResolvedValue({ status: 'NONE' });
        tx.orgMembershipProcess.findFirst.mockResolvedValue(null);
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        await expect(unarchiveApplication(1, 2)).resolves.toEqual({ status: 'BLOCKED' });
        expect(tx.orgMembershipProcess.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'BLOCKED', archivedFromStatus: null }),
        }));
    });

    it('refuses an actor who joined the household after the first check, under the household lock, writing nothing', async () => {
        findUnique.mockResolvedValue(row({ status: 'ARCHIVED', archivedFromStatus: 'INTAKE' }));
        tx.orgMembership.findUnique.mockResolvedValue({ status: 'NONE' });
        tx.orgMembershipProcess.findFirst.mockResolvedValue(null);
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        actorJoinsBeforeTheLock();
        await expect(unarchiveApplication(1, 2)).rejects.toMatchObject({ code: 'same_household_applicant' });
        expect(householdLockedBeforeRecheck()).toBe(true);
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(settleAfterEvent).not.toHaveBeenCalled();
    });

    it('refuses a review whose subject moved household before the lock, writing nothing', async () => {
        findUnique.mockResolvedValue(row({ ...movedReview, status: 'ARCHIVED', archivedFromStatus: 'PENDING_BG_REVIEW' }));
        tx.orgMembershipProcess.findFirst.mockResolvedValue(null);
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        subjectMovesBeforeTheLock();
        try {
            await expect(unarchiveApplication(1, 2)).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringContaining('changed while it was being reviewed') });
        } finally {
            jest.mocked(reviewHouseholds).mockResolvedValue([5]);
            tx.person.findUnique.mockReset();
        }
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(settleAfterEvent).not.toHaveBeenCalled();
    });

    it('a denied household reopens nothing', async () => {
        findUnique.mockResolvedValue(row({ status: 'ARCHIVED', archivedFromStatus: 'BLOCKED' }));
        tx.orgMembership.findUnique.mockResolvedValue({ status: 'DENIED' });
        await expect(unarchiveApplication(1, 2)).rejects.toMatchObject({ code: 'wrong_phase', message: expect.stringMatching(/Restore the household/) });
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    describe('signing request across a denial', () => {
        const reopen = async () => {
            findUnique.mockResolvedValue(row({ status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', zohoEnvelopeId: 'req-1', zohoActionId: 'act-1', zohoSignerPersonId: 7, contractSignedAt: null }));
            tx.orgMembership.findUnique.mockResolvedValue({ status: 'NONE' });
            tx.orgMembershipProcess.findFirst.mockResolvedValue(null);
            tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
            await unarchiveApplication(1, 2);
            return tx.orgMembershipProcess.updateMany.mock.calls[0][0].data;
        };
        afterEach(() => tx.auditLog.findFirst.mockReset());

        it('keeps the request and asks Zoho when the household was not denied since the close', async () => {
            tx.auditLog.findFirst.mockResolvedValueOnce({ id: 40 }).mockResolvedValueOnce(null);
            expect(await reopen()).not.toHaveProperty('zohoEnvelopeId');
            expect(pickUpMissedSignature).toHaveBeenCalled();
        });

        it("forgets the request in the reopen write when the close was a denial's, a refund's on a denied household or a restore's, or a denial follows it", async () => {
            tx.auditLog.findFirst.mockResolvedValueOnce({ id: 40 }).mockResolvedValueOnce({ id: 41 });
            expect(await reopen()).toMatchObject({ zohoEnvelopeId: null, zohoActionId: null, zohoSignerPersonId: null });
            expect(pickUpMissedSignature).not.toHaveBeenCalled();
            expect(tx.auditLog.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
                where: {
                    OR: [
                        {
                            id: 40,
                            OR: [
                                { newData: { path: ['reason'], equals: 'household denied' } },
                                { newData: { path: ['closeReason'], equals: 'household denied' } },
                                { newData: { path: ['reason'], equals: 'household restored' } },
                            ],
                        },
                        expect.objectContaining({ tableName: 'OrgMembership', secondaryAffectedEntity: 5, id: { gt: 40 } }),
                    ],
                },
            }));
            expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
                data: expect.objectContaining({ newData: expect.objectContaining({ zohoEnvelopeId: null, reason: 'household denied since close' }) }),
            }));
        });
    });
});

describe('unarchiveApplication (Reopen) within the membership year', () => {
    // Boundary Aug 1, so each renewal window opens Jun 1.
    const boundary = new Date('2020-08-01T00:00:00.000Z');
    const at = (iso: string) => jest.useFakeTimers({ now: new Date(iso) });

    beforeEach(() => {
        jest.clearAllMocks();
        tx.boardSettings.findUnique.mockResolvedValue({ orgMembershipYearBoundary: boundary });
        tx.orgMembership.findUnique.mockResolvedValue({ status: 'ACTIVE' });
        tx.orgMembershipProcess.findFirst.mockResolvedValue(null);
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
    });
    afterEach(() => jest.useRealTimers());

    const renewal = (createdAt: string) =>
        row({ kind: 'RENEWAL', status: 'ARCHIVED', archivedFromStatus: 'PENDING_RENEWAL', createdAt: new Date(createdAt) });

    it('reopens inside the same year', async () => {
        at('2026-12-01T00:00:00.000Z');
        findUnique.mockResolvedValue(renewal('2026-07-01T00:00:00.000Z'));
        await expect(unarchiveApplication(1, 2)).resolves.toEqual({ status: 'PENDING_RENEWAL' });
    });

    it("refuses once the next year's renewal window has opened", async () => {
        at('2027-06-02T00:00:00.000Z');
        findUnique.mockResolvedValue(renewal('2026-07-01T00:00:00.000Z'));
        await expect(unarchiveApplication(1, 2)).rejects.toMatchObject({
            code: 'wrong_phase',
            message: "This application is for 2026-2027. The 2027-2028 renewal period has started, so it can't be reopened; use the new renewal.",
        });
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('reopens as before when no boundary is configured', async () => {
        at('2027-06-02T00:00:00.000Z');
        tx.boardSettings.findUnique.mockResolvedValue({ orgMembershipYearBoundary: null });
        findUnique.mockResolvedValue(renewal('2020-07-01T00:00:00.000Z'));
        await expect(unarchiveApplication(1, 2)).resolves.toEqual({ status: 'PENDING_RENEWAL' });
    });

    it('dates an off-season joining application to the year live at its creation', async () => {
        tx.orgMembership.findUnique.mockResolvedValue({ status: 'PENDING' });
        findUnique.mockResolvedValue(row({ kind: 'INITIAL', status: 'ARCHIVED', archivedFromStatus: 'INTAKE', createdAt: new Date('2026-03-01T00:00:00.000Z') }));

        at('2026-05-31T12:00:00.000Z');
        await expect(unarchiveApplication(1, 2)).resolves.toEqual({ status: 'INTAKE' });

        at('2026-06-01T12:00:00.000Z');
        await expect(unarchiveApplication(1, 2)).rejects.toMatchObject({
            message: "This application is for 2025-2026. The 2026-2027 renewal period has started, so it can't be reopened; start a new application.",
        });
    });

    it('reads the year stored on the application over its creation date', async () => {
        tx.orgMembership.findUnique.mockResolvedValue({ status: 'PENDING' });
        findUnique.mockResolvedValue(row({ kind: 'INITIAL', status: 'ARCHIVED', archivedFromStatus: 'INTAKE', membershipYear: 2026, createdAt: new Date('2026-03-01T00:00:00.000Z') }));

        at('2026-06-01T12:00:00.000Z');
        await expect(unarchiveApplication(1, 2)).resolves.toEqual({ status: 'INTAKE' });
    });

    it("refuses an agreement whose year has ended, and reopens one whose year runs", async () => {
        const agreement = row({ kind: 'PERSON_AGREEMENT', status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION', orgMembershipId: null, subjectPersonId: 4, membershipYear: 2025 });
        findUnique.mockResolvedValue(agreement);

        at('2026-07-31T12:00:00.000Z');
        await expect(unarchiveApplication(1, 2)).resolves.toEqual({ status: 'PENDING_EXTERNAL_ACTION' });

        tx.orgMembershipProcess.updateMany.mockClear();
        at('2026-08-01T12:00:00.000Z');
        await expect(unarchiveApplication(1, 2)).rejects.toMatchObject({
            code: 'wrong_phase',
            message: "This agreement is for 2025-2026, which has ended, so it can't be reopened.",
        });
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    describe('a paid row closed with no year', () => {
        const paid = (over: Partial<OrgMembershipProcess>) => row({
            kind: 'RENEWAL', status: 'ARCHIVED', archivedFromStatus: 'PENDING_BG_CLEARANCE',
            createdAt: new Date('2026-06-05T00:00:00.000Z'), paidAt: new Date('2026-06-10T00:00:00.000Z'), appliesToYear: null, ...over,
        });
        const written = () => tx.orgMembershipProcess.updateMany.mock.calls[0][0].data;

        it('reopens with the year its payment falls in, and audits it', async () => {
            at('2026-12-01T00:00:00.000Z');
            findUnique.mockResolvedValue(paid({}));
            await unarchiveApplication(1, 2);
            expect(written()).toMatchObject({ status: 'PENDING_BG_CLEARANCE', appliesToYear: 2026 });
            expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
                data: expect.objectContaining({ newData: expect.objectContaining({ appliesToYear: 2026 }) }),
            }));
        });

        it('places a payment before the window opens in the year before', async () => {
            at('2026-12-01T00:00:00.000Z');
            findUnique.mockResolvedValue(paid({ createdAt: new Date('2026-06-01T00:00:00.000Z'), paidAt: new Date('2026-05-31T00:00:00.000Z') }));
            await unarchiveApplication(1, 2);
            expect(written()).toMatchObject({ appliesToYear: 2025 });
        });

        it.each([
            ['a recorded year', { appliesToYear: 2025 }],
            ['no payment', { paidAt: null }],
        ] as const)('leaves the year alone with %s', async (_label, over) => {
            at('2026-12-01T00:00:00.000Z');
            findUnique.mockResolvedValue(paid(over));
            await unarchiveApplication(1, 2);
            expect(written()).not.toHaveProperty('appliesToYear');
        });

        it('writes no year when no boundary is configured', async () => {
            at('2026-12-01T00:00:00.000Z');
            tx.boardSettings.findUnique.mockResolvedValue({ orgMembershipYearBoundary: null });
            findUnique.mockResolvedValue(paid({}));
            await unarchiveApplication(1, 2);
            expect(written()).not.toHaveProperty('appliesToYear');
        });
    });

    it('leaves per-person kinds alone', async () => {
        at('2027-06-02T00:00:00.000Z');
        findUnique.mockResolvedValue(row({ kind: 'PERSON_BG', orgMembershipId: null, subjectPersonId: 7, status: 'ARCHIVED', archivedFromStatus: 'PENDING_BG_REVIEW', createdAt: new Date('2020-07-01T00:00:00.000Z') }));
        await expect(unarchiveApplication(1, 2)).resolves.toEqual({ status: 'PENDING_BG_REVIEW' });
    });
});
