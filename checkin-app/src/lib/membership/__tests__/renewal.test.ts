/**
 * @jest-environment node
 */
/**
 * Unit tests for renewal.ts edge logic (prisma mocked, no DB):
 *   - beginRenewal: a process not in PENDING_RENEWAL → RenewalError wrong_phase;
 *     a DENIED household (raised) or one with a BLOCKED application is refused;
 *     every other path lands at PENDING_EXTERNAL_ACTION (a fresh agreement is
 *     signed each cycle), then the household is settled on its people's checks
 *     and the external advance is re-run.
 */
import { beginRenewal, createRenewalProcess, householdApplicationOpenOrBlockedWhere, grantableYears, RenewalError, bgFreshThreshold, bgValidUntilBoundary, membershipYearCycle, membershipYearCycleForLabel, coveredThrough, validThroughShown, runRenewalSweep } from '@/lib/membership/renewal';
import { bgFreshThreshold as personBgFreshThreshold } from '@/lib/membership/personBgCheck';
import { IN_FLIGHT_RENEWAL, handledThisCycleWhere } from '@/lib/membership/lifecycle';
import { logger } from '@/lib/logger';

const mockTx = {
    $queryRaw: jest.fn(),
    orgMembershipProcess: { findFirst: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
    orgMembership: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    auditLog: { create: jest.fn() },
};

jest.mock('@/lib/membership/paymentRows');
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        orgMembershipProcess: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn() },
        orgMembership: { findUnique: jest.fn(), findMany: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
        $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(mockTx)),
    },
}));

jest.mock('@/lib/membership/external', () => ({ advanceExternalIfComplete: jest.fn() }));
jest.mock('@/lib/membership/householdStatus', () => ({ raiseDeniedHouseholdActivity: jest.fn() }));
jest.mock('@/lib/membership/signingRequestCopy', () => ({ copySigningToRequests: jest.fn() }));
jest.mock('@/lib/membership/settleHouseholdBg', () => ({ settleAfterEvent: jest.fn() }));
jest.mock('@/lib/membership/checkGate', () => ({ refreshCheckGates: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/membership/payment', () => ({ yearVariantId: jest.fn() }));
jest.mock('@/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }, logBackendError: jest.fn() }));

jest.mock('@/lib/membership/review', () => ({
    notifyReviewers: jest.fn().mockResolvedValue(undefined),
    applyVolunteerFamilyStatus: jest.fn().mockResolvedValue(undefined),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const prisma = require('@/lib/prisma').default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { notifyReviewers, applyVolunteerFamilyStatus } = require('@/lib/membership/review');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { advanceExternalIfComplete } = require('@/lib/membership/external');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { raiseDeniedHouseholdActivity } = require('@/lib/membership/householdStatus');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { settleAfterEvent } = require('@/lib/membership/settleHouseholdBg');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { yearVariantId } = require('@/lib/membership/payment');

beforeEach(() => jest.clearAllMocks());

describe('bgFreshThreshold', () => {
    it('is the same cutoff as the per-person one when the target month is short', () => {
        const boundary = new Date('2027-05-31');
        expect(bgFreshThreshold(boundary, 27)).toEqual(new Date('2025-03-01'));
        expect(bgFreshThreshold(boundary, 27)).toEqual(personBgFreshThreshold(boundary, 27));
    });

    it.each([27, 29])('leaves a check dated on or after the cutoff valid past the boundary, and one dated before it not, at %i months', (months) => {
        const DAY = 86_400_000;
        for (let b = Date.UTC(2026, 0, 1); b < Date.UTC(2028, 0, 1); b += DAY) {
            const boundary = new Date(b);
            const settings = { orgMembershipYearBoundary: boundary, bgRecheckMonths: months };
            const cutoff = bgFreshThreshold(boundary, months)!.getTime();
            for (const offset of [-4, -3, -2, -1, 0, 1, 2, 3, 4]) {
                const validUntil = bgValidUntilBoundary(new Date(cutoff + offset * DAY), settings)!;
                expect(validUntil.getTime() > b).toBe(offset >= 0);
            }
        }
    });
});

describe('bgValidUntilBoundary', () => {
    const boundary = new Date(Date.UTC(2000, 7, 1)); // Aug 1 (year ignored — month/day only)
    const settings = { orgMembershipYearBoundary: boundary, bgRecheckMonths: 12 };

    it('mid-cycle check: raw expiry a year later, well before Aug 1 → that Aug 1 occurrence', () => {
        const last = new Date(Date.UTC(2026, 0, 15, 10, 0)); // 2026-01-15T10:00Z
        expect(bgValidUntilBoundary(last, settings)).toEqual(new Date(Date.UTC(2027, 7, 1)));
    });

    it('check dated on the cutoff day, whatever its time → covers the year that boundary opens, so the next boundary', () => {
        for (const last of ['2026-08-01T00:00:00Z', '2026-08-01T14:32:00Z']) {
            expect(bgValidUntilBoundary(new Date(last), settings)).toEqual(new Date(Date.UTC(2028, 7, 1)));
        }
    });

    it('check dated the day before the cutoff → that boundary', () => {
        expect(bgValidUntilBoundary(new Date('2026-07-31T23:59:00Z'), settings)).toEqual(new Date(Date.UTC(2027, 7, 1)));
    });

    it('expiry rolled over a short month onto the boundary (Jan 31 + 1mo → Mar 1) → that boundary', () => {
        const short = { orgMembershipYearBoundary: new Date('2000-03-01'), bgRecheckMonths: 1 };
        expect(bgValidUntilBoundary(new Date('2026-01-31'), short)).toEqual(new Date('2026-03-01'));
        expect(bgValidUntilBoundary(new Date('2026-02-01'), short)).toEqual(new Date('2027-03-01'));
    });

    it('late-in-year check whose raw expiry crosses the boundary → next year\'s boundary', () => {
        const last = new Date(Date.UTC(2026, 10, 20)); // 2026-11-20 -> raw expiry 2027-11-20, past Aug 1 2027
        expect(bgValidUntilBoundary(last, settings)).toEqual(new Date(Date.UTC(2028, 7, 1)));
    });

    it('bgRecheckMonths = 0 → null (policy unset)', () => {
        const last = new Date(Date.UTC(2026, 0, 15));
        expect(bgValidUntilBoundary(last, { ...settings, bgRecheckMonths: 0 })).toBeNull();
    });

    it('lastBackgroundCheck = null → null', () => {
        expect(bgValidUntilBoundary(null, settings)).toBeNull();
    });

    it('orgMembershipYearBoundary = null → null', () => {
        const last = new Date(Date.UTC(2026, 0, 15));
        expect(bgValidUntilBoundary(last, { ...settings, orgMembershipYearBoundary: null })).toBeNull();
    });
});

describe('membershipYearCycle', () => {
    // Sep 1 boundary (year ignored — month/day only), so the lead window opens Jul 1.
    const boundary = new Date(Date.UTC(2000, 8, 1));

    // One flip per year, at windowStart, and continuous across the boundary itself:
    // every date in a cycle reports the same label and the same settledSince.
    it.each([
        ['in season, before the boundary', Date.UTC(2026, 7, 10), '2026-2027', Date.UTC(2026, 6, 1)],
        ['just past the boundary', Date.UTC(2026, 8, 15), '2026-2027', Date.UTC(2026, 6, 1)],
        ['deep off-season, next spring', Date.UTC(2027, 5, 15), '2026-2027', Date.UTC(2026, 6, 1)],
        ['the next window opens', Date.UTC(2027, 6, 15), '2027-2028', Date.UTC(2027, 6, 1)],
    ])('%s', (_label, now, expectedLabel, expectedSettledSince) => {
        const [startYear, endYear] = expectedLabel.split('-').map(Number);
        expect(membershipYearCycle(boundary, new Date(now))).toEqual({
            label: expectedLabel,
            settledSince: new Date(expectedSettledSince),
            cycleStart: new Date(Date.UTC(startYear, 8, 1)),
            cycleEnd: new Date(Date.UTC(endYear, 8, 1)),
        });
    });

    // The money horizon: settled ⇒ the boundary closing the live year; not settled ⇒
    // the one that opened it — so an un-renewed household reads as lapsed the day
    // after the boundary instead of rolling forward a year.
    it('coveredThrough: settled reaches cycleEnd, unsettled stops at cycleStart', () => {
        const cycle = membershipYearCycle(boundary, new Date(Date.UTC(2026, 8, 15)));
        expect(coveredThrough(cycle, true)).toEqual(new Date(Date.UTC(2027, 8, 1)));
        expect(coveredThrough(cycle, false)).toEqual(new Date(Date.UTC(2026, 8, 1)));
    });

    it('validThroughShown: the end of the last settled year, the live year\'s end once settled for it', () => {
        const cycle = membershipYearCycle(boundary, new Date(Date.UTC(2026, 8, 15))); // live year 2026
        expect(validThroughShown(boundary, cycle, 2026)).toEqual(new Date(Date.UTC(2027, 8, 1)));
        expect(validThroughShown(boundary, cycle, 2025)).toEqual(new Date(Date.UTC(2026, 8, 1)));
        expect(validThroughShown(boundary, cycle, 2023)).toEqual(new Date(Date.UTC(2024, 8, 1)));
        expect(validThroughShown(boundary, cycle, null)).toEqual(new Date(Date.UTC(2026, 8, 1)));
    });

    it('flips on the day the window opens, not the day before', () => {
        expect(membershipYearCycle(boundary, new Date(Date.UTC(2027, 5, 30))).label).toBe('2026-2027');
        expect(membershipYearCycle(boundary, new Date(Date.UTC(2027, 6, 1))).label).toBe('2027-2028');
    });
});

describe('membershipYearCycleForLabel', () => {
    // Sep 1 boundary — settledSince = boundary - 2 months = Jul 1 of the start year.
    const boundary = new Date(Date.UTC(2000, 8, 1));

    it.each([
        ['in-season label', '2026-2027', Date.UTC(2026, 6, 1), Date.UTC(2027, 6, 1)],
        ['off-season label', '2025-2026', Date.UTC(2025, 6, 1), Date.UTC(2026, 6, 1)],
        ['early label', '2023-2024', Date.UTC(2023, 6, 1), Date.UTC(2024, 6, 1)],
        ['future label', '2028-2029', Date.UTC(2028, 6, 1), Date.UTC(2029, 6, 1)],
    ])('%s', (_desc, label, expectedSince, expectedBefore) => {
        const result = membershipYearCycleForLabel(boundary, label);
        expect(result).toEqual({
            label,
            settledSince: new Date(expectedSince),
            settledBefore: new Date(expectedBefore),
        });
    });

    it('agrees with membershipYearCycle for the current cycle (in-season)', () => {
        const now = new Date(Date.UTC(2026, 7, 10));
        const live = membershipYearCycle(boundary, now);
        const fromLabel = membershipYearCycleForLabel(boundary, live.label)!;
        expect(fromLabel.settledSince).toEqual(live.settledSince);
    });

    it('agrees with membershipYearCycle for the current cycle (off-season)', () => {
        const now = new Date(Date.UTC(2027, 3, 15));
        const live = membershipYearCycle(boundary, now);
        const fromLabel = membershipYearCycleForLabel(boundary, live.label)!;
        expect(fromLabel.settledSince).toEqual(live.settledSince);
    });

    it('rejects malformed labels', () => {
        expect(membershipYearCycleForLabel(boundary, 'abc')).toBeNull();
        expect(membershipYearCycleForLabel(boundary, '2026')).toBeNull();
        expect(membershipYearCycleForLabel(boundary, '2026-2028')).toBeNull();
    });
});

describe('grantableYears', () => {
    // Boundary month/day = Sep 1; lead window is 2 months → season opens Jul 1.
    const boundaryConfig = new Date(Date.UTC(2020, 8, 1));
    const inProgress2026 = { year: 2026, label: '2026-2027' };
    const coming2027 = { year: 2027, label: '2027-2028' };

    it.each([
        ['off season', Date.UTC(2027, 2, 15), [inProgress2026]],
        ['the day before the window opens', Date.UTC(2027, 5, 30), [inProgress2026]],
        ['the day the window opens', Date.UTC(2027, 6, 1), [inProgress2026, coming2027]],
        ['the day before the boundary', Date.UTC(2027, 7, 31), [inProgress2026, coming2027]],
        ['the boundary day', Date.UTC(2027, 8, 1), [coming2027]],
        ['the day after the boundary', Date.UTC(2027, 8, 2), [coming2027]],
    ])('%s', (_label, now, expected) => {
        expect(grantableYears(boundaryConfig, new Date(now))).toEqual(expected);
    });

    it('offers no year with no boundary set', () => {
        expect(grantableYears(null, new Date(Date.UTC(2027, 2, 15)))).toEqual([]);
    });
});

describe('beginRenewal', () => {
    it('throws RenewalError wrong_phase when the process is not PENDING_RENEWAL', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue({ id: 5, status: 'PENDING_PAYMENT', orgMembershipId: 9 });

        await expect(beginRenewal(5, 42)).rejects.toMatchObject({
            name: 'RenewalError',
            code: 'wrong_phase',
        });
        await expect(beginRenewal(5, 42)).rejects.toBeInstanceOf(RenewalError);
    });

    it('throws RenewalError not_found when the process does not exist', async () => {
        prisma.orgMembershipProcess.findUnique.mockResolvedValue(null);
        await expect(beginRenewal(5, 42)).rejects.toMatchObject({ code: 'not_found' });
    });

    describe('from PENDING_RENEWAL', () => {
        const pending = { id: 5, status: 'PENDING_RENEWAL', orgMembershipId: 9 };

        beforeEach(() => {
            prisma.orgMembershipProcess.findUnique.mockResolvedValue(pending);
            prisma.orgMembership.findUnique.mockResolvedValue({ householdId: 7 });
            prisma.boardSettings.findUnique.mockResolvedValue({ orgMembershipYearBoundary: new Date(Date.UTC(2026, 8, 1)), bgRecheckMonths: 12 });
            mockTx.$queryRaw.mockResolvedValue([{ status: 'ACTIVE' }]);
            mockTx.orgMembershipProcess.findFirst.mockResolvedValue(null);
            mockTx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
            advanceExternalIfComplete.mockResolvedValue(null);
            prisma.orgMembershipProcess.findUniqueOrThrow.mockResolvedValue({ ...pending, status: 'PENDING_PAYMENT' });
        });

        it('lands at PENDING_EXTERNAL_ACTION without stamping, then settles the household on its people\'s checks', async () => {
            await beginRenewal(5, 42);

            expect(mockTx.orgMembershipProcess.updateMany).toHaveBeenCalledWith({
                where: { id: 5, status: 'PENDING_RENEWAL' },
                data: expect.not.objectContaining({ bgClearedAt: expect.anything() }),
            });
            // Settle stamps a qualifying household, and blocks one whose adult is disputed.
            expect(settleAfterEvent).toHaveBeenCalledWith(7, expect.any(String), {}, expect.anything());
            expect(applyVolunteerFamilyStatus).not.toHaveBeenCalled();
            expect(notifyReviewers).not.toHaveBeenCalled();
        });

        it('confirming clears a "won\'t renew" note in the same transaction, with its audit row', async () => {
            mockTx.orgMembership.updateMany.mockResolvedValueOnce({ count: 1 });

            await beginRenewal(5, 42);

            expect(mockTx.orgMembership.updateMany).toHaveBeenCalledWith({
                where: { id: 9, notRenewingYear: { not: null } },
                data: { notRenewingYear: null },
            });
            expect(mockTx.auditLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ tableName: 'OrgMembership', affectedEntityId: 9, newData: { notRenewingYear: null } }),
            });
        });


        it('double-submit loser (count 0) → no audit, no allowlist match, no ping', async () => {
            mockTx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });

            await beginRenewal(5, 42);

            expect(mockTx.auditLog.create).not.toHaveBeenCalled();
            expect(mockTx.orgMembership.updateMany).not.toHaveBeenCalled();
            expect(settleAfterEvent).not.toHaveBeenCalled();
            expect(applyVolunteerFamilyStatus).not.toHaveBeenCalled();
            expect(notifyReviewers).not.toHaveBeenCalled();
        });

        it('re-runs the external advance and returns its result when the gate is already met (F-26)', async () => {
            advanceExternalIfComplete.mockResolvedValue({ ...pending, status: 'PENDING_PAYMENT' });

            await expect(beginRenewal(5, 42)).resolves.toEqual({ ...pending, status: 'PENDING_PAYMENT' });
            expect(advanceExternalIfComplete).toHaveBeenCalledWith(5);
        });

        it('a DENIED household is refused, nothing written, and raised to the board', async () => {
            mockTx.$queryRaw.mockResolvedValue([{ status: 'DENIED' }]);

            await expect(beginRenewal(5, 42)).rejects.toMatchObject({ code: 'denied' });
            expect(mockTx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
            expect(raiseDeniedHouseholdActivity).toHaveBeenCalledWith(expect.objectContaining({ householdId: 7, processId: 5, personId: 42 }));
        });

        it('a household with a BLOCKED application is refused (F-30)', async () => {
            mockTx.orgMembershipProcess.findFirst.mockResolvedValue({ id: 3 });

            await expect(beginRenewal(5, 42)).rejects.toMatchObject({ code: 'blocked' });
            expect(mockTx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
            expect(raiseDeniedHouseholdActivity).not.toHaveBeenCalled();
        });
    });
});

describe('runRenewalSweep skip-probe shape', () => {
    it('in-flight arm stays kind=RENEWAL, opened since the window; the settled arm is the handled fragment on either application kind', async () => {
        // Pins the OR restructure: re-wrapping the whole probe in kind:"RENEWAL"
        // would restore double-billing of families that joined inside the window,
        // and a household's archived re-sign must not count as an application handled.
        const boundary = new Date(Date.UTC(2000, 7, 1)); // Aug 1
        prisma.boardSettings.findUnique.mockResolvedValue({ orgMembershipYearBoundary: boundary });
        prisma.orgMembership.findMany.mockResolvedValue([]);
        yearVariantId.mockResolvedValue('111');

        const now = new Date(Date.UTC(2026, 6, 15)); // Jul 15 — inside the 2-month window
        await runRenewalSweep(now);

        const arg = prisma.orgMembership.findMany.mock.calls[0][0];
        // The window opened on Jun 1, at midnight in Chicago (CDT, UTC-5).
        const windowStart = new Date('2026-06-01T05:00:00Z');
        expect(arg.select.processes.where).toEqual({
            OR: [
                { kind: 'RENEWAL', status: { in: [...IN_FLIGHT_RENEWAL] }, membershipYear: 2026 },
                { kind: { in: ['INITIAL', 'RENEWAL'] }, ...handledThisCycleWhere(2026, windowStart) },
            ],
        });
    });

    it('opens the window at the org\'s midnight, not UTC\'s', async () => {
        const boundary = new Date(Date.UTC(2000, 7, 1)); // Aug 1: the window opens Jun 1
        prisma.boardSettings.findUnique.mockResolvedValue({ orgMembershipYearBoundary: boundary });
        prisma.orgMembership.findMany.mockResolvedValue([]);
        yearVariantId.mockResolvedValue('111');

        // 8 PM on May 31 in Chicago, already Jun 1 in UTC.
        const result = await runRenewalSweep(new Date('2026-06-01T01:00:00Z'));
        expect(result).toEqual({ opened: 0, skipped: 0, reason: 'not yet within renewal window' });
        expect(prisma.orgMembership.findMany).not.toHaveBeenCalled();
    });
});

describe('runRenewalSweep coming-year product', () => {
    const boundary = new Date(Date.UTC(2000, 7, 1)); // Aug 1
    const now = new Date(Date.UTC(2026, 6, 15, 12)); // Jul 15 — inside the window for 2026-2027

    beforeEach(() => {
        prisma.boardSettings.findUnique.mockResolvedValue({ orgMembershipYearBoundary: boundary });
        prisma.orgMembership.findMany.mockResolvedValue([]);
    });

    it('opens nothing and names the year when the coming year has no product', async () => {
        yearVariantId.mockResolvedValue(null);
        const result = await runRenewalSweep(now);
        expect(result).toEqual({ opened: 0, skipped: 0, reason: 'no membership product set for 2026-2027' });
        expect(yearVariantId).toHaveBeenCalledWith(2026);
        expect(prisma.orgMembership.findMany).not.toHaveBeenCalled();
    });

    it('opens renewals when the coming year has a product', async () => {
        yearVariantId.mockResolvedValue('111');
        const result = await runRenewalSweep(now);
        expect(result).not.toHaveProperty('reason');
        expect(prisma.orgMembership.findMany).toHaveBeenCalled();
    });
});

describe("runRenewalSweep and an earlier year's renewal", () => {
    const boundary = new Date(Date.UTC(2000, 7, 1)); // Aug 1: the window opens Jun 1
    const now = new Date(Date.UTC(2026, 6, 15, 12)); // Jul 15, inside the 2026-2027 window
    const earlier = (rows: { id: number; status: string; paidAt: Date | null }[]) => {
        mockTx.orgMembershipProcess.findMany.mockResolvedValueOnce(rows.map(({ id }) => ({ id }))).mockResolvedValueOnce(rows);
    };

    beforeEach(() => {
        prisma.boardSettings.findUnique.mockResolvedValue({ orgMembershipYearBoundary: boundary });
        yearVariantId.mockResolvedValue('111');
        prisma.orgMembership.findMany.mockResolvedValue([{ id: 3, processes: [] }]);
        mockTx.$queryRaw.mockResolvedValue([{ status: 'ACTIVE' }]);
        mockTx.orgMembershipProcess.findFirst.mockResolvedValue(null);
        mockTx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        mockTx.orgMembershipProcess.create.mockResolvedValue({ id: 50, kind: 'RENEWAL', status: 'PENDING_RENEWAL' });
    });

    it('closes one mid-signing as the system, then opens the coming year', async () => {
        earlier([{ id: 21, status: 'PENDING_EXTERNAL_ACTION', paidAt: null }]);

        await expect(runRenewalSweep(now)).resolves.toMatchObject({ opened: 1, skipped: 0 });
        expect(mockTx.orgMembershipProcess.findMany.mock.calls[0][0].where).toEqual({ orgMembershipId: 3, kind: 'RENEWAL', status: { in: [...IN_FLIGHT_RENEWAL] }, membershipYear: { lt: 2026 } });
        expect(mockTx.orgMembershipProcess.updateMany).toHaveBeenCalledWith({
            where: { id: 21, status: 'PENDING_EXTERNAL_ACTION', paidAt: null },
            data: expect.objectContaining({ status: 'ARCHIVED', archivedFromStatus: 'PENDING_EXTERNAL_ACTION' }),
        });
        expect(mockTx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            actorSystem: 'system:renewal-open',
            affectedEntityId: 21,
            newData: { status: 'ARCHIVED', reason: "next year's renewals opened" },
        }) });
        expect(mockTx.orgMembershipProcess.create).toHaveBeenCalledWith({ data: { orgMembershipId: 3, kind: 'RENEWAL', status: 'PENDING_RENEWAL', membershipYear: 2026 } });
    });

    it('never closes a renewal for the coming year: the household is skipped', async () => {
        prisma.orgMembership.findMany.mockResolvedValue([{ id: 3, processes: [{ id: 22 }] }]);

        await expect(runRenewalSweep(now)).resolves.toMatchObject({ opened: 0, skipped: 1 });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(mockTx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('leaves one with a payment recorded open, logs it at warn and skips the household', async () => {
        earlier([{ id: 21, status: 'PENDING_BG_CLEARANCE', paidAt: new Date('2025-07-01T00:00:00Z') }]);

        await expect(runRenewalSweep(now)).resolves.toMatchObject({ opened: 0, skipped: 1 });
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('payment recorded'), 3, 21);
        expect(mockTx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        expect(mockTx.orgMembershipProcess.create).not.toHaveBeenCalled();
    });
});

describe('createRenewalProcess when the insert fails', () => {
    beforeEach(() => {
        mockTx.$queryRaw.mockResolvedValueOnce([{ status: 'ACTIVE', householdId: 5 }]);
        mockTx.orgMembershipProcess.findFirst.mockResolvedValueOnce(null);
    });

    it('opens nothing and audits nothing when another open won the insert', async () => {
        mockTx.orgMembershipProcess.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
        await expect(createRenewalProcess(3, 2026)).resolves.toBeNull();
        expect(mockTx.auditLog.create).not.toHaveBeenCalled();
    });

    it('passes any other failure on, rather than reading it as a renewal already open', async () => {
        mockTx.orgMembershipProcess.create.mockRejectedValueOnce(new Error('connection lost'));
        await expect(createRenewalProcess(3, 2026)).rejects.toThrow('connection lost');
    });
});

describe('householdApplicationOpenOrBlockedWhere', () => {
    it('counts a paid application owed a refund, joining or renewing, as one that stops another starting', () => {
        expect(householdApplicationOpenOrBlockedWhere.OR).toContainEqual({ kind: { in: ['INITIAL', 'RENEWAL'] }, status: 'PENDING_REFUND' });
    });
});
