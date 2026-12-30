/**
 * @jest-environment node
 */
import prisma from '@/lib/prisma';
import { grantMembership, grantMessage, type GrantResult } from '@/lib/membership/grant';
import { ORG_DOMAIN } from '@/lib/config';
import { HOUSEHOLD_CHANGED, openingYearChangedMessage, STAFF_HOUSEHOLD } from '@/lib/membership/grantRefusals';
import { raiseDeniedHouseholdActivity } from '@/lib/membership/householdStatus';
import { createRenewalProcess } from '@/lib/membership/renewal';
import { certifyPaymentPlan, PaymentError, yearVariantId } from '@/lib/membership/payment';
import { testMembershipYear } from '@/test-helpers/membershipYear';
import { GRANT_NEEDS_LEAD_EMAIL, hasLeadWithEmail } from '@/lib/household/leads';

jest.mock('@/lib/prisma', () => {
    const db = {
        orgMembership: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), createMany: jest.fn() },
        orgMembershipProcess: { findFirst: jest.fn(), findMany: jest.fn(), findUniqueOrThrow: jest.fn(), create: jest.fn() },
        person: { findMany: jest.fn().mockResolvedValue([]) },
        boardSettings: { findUnique: jest.fn().mockResolvedValue({ orgMembershipYearBoundary: new Date(Date.UTC(2000, 7, 1)) }) },
        auditLog: { create: jest.fn() },
        $queryRaw: jest.fn(),
        $transaction: jest.fn((fn: (tx: unknown) => unknown): unknown => fn(db)),
    };
    return { __esModule: true, default: db };
});
jest.mock('@/lib/membership/renewal', () => ({
    ...jest.requireActual('@/lib/membership/renewal'),
    createRenewalProcess: jest.fn(),
}));
jest.mock('@/lib/membership/payment', () => ({
    ...jest.requireActual('@/lib/membership/payment'),
    certifyPaymentPlan: jest.fn().mockResolvedValue(undefined),
    yearVariantId: jest.fn(),
}));
jest.mock('@/lib/household/leads', () => ({
    ...jest.requireActual('@/lib/household/leads'),
    hasLeadWithEmail: jest.fn().mockResolvedValue(true),
}));
jest.mock('@/lib/membership/householdStatus', () => ({
    ...jest.requireActual('@/lib/membership/householdStatus'),
    raiseDeniedHouseholdActivity: jest.fn().mockResolvedValue(undefined),
}));

// The year an application opens for now, under the August 1 boundary mocked above.
const LIVE_YEAR = testMembershipYear(new Date(Date.UTC(2000, 7, 1)));

const findUnique = jest.mocked(prisma.orgMembership.findUnique);
const raise = jest.mocked(raiseDeniedHouseholdActivity);

type Membership = Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>;

describe('grantMembership before it reads any application', () => {
    beforeEach(() => jest.clearAllMocks());

    it('refuses a DENIED household without raising it to the board', async () => {
        findUnique.mockResolvedValue({ status: 'DENIED' } as Membership);
        await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, LIVE_YEAR, 'DENIED')).rejects.toThrow('This household is denied. Restore it before granting membership.');
        expect(raise).not.toHaveBeenCalled();
        expect(prisma.orgMembershipProcess.findFirst).not.toHaveBeenCalled();
    });

    it('reads a household with no membership row as NONE', async () => {
        findUnique.mockResolvedValue(null);
        await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, LIVE_YEAR, 'ACTIVE')).rejects.toThrow(HOUSEHOLD_CHANGED);
        expect(prisma.orgMembershipProcess.findFirst).not.toHaveBeenCalled();
    });

    it('changes nothing when the Board saw ACTIVE and the household was revoked before the grant', async () => {
        findUnique.mockResolvedValue({ status: 'REVOKED' } as Membership);
        await expect(grantMembership(7, { actorId: 99, reason: 'check' }, LIVE_YEAR, 'ACTIVE')).rejects.toMatchObject({ code: 'wrong_phase', message: HOUSEHOLD_CHANGED });
        expect(prisma.orgMembershipProcess.findFirst).not.toHaveBeenCalled();
        expect(createRenewalProcess).not.toHaveBeenCalled();
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
        expect(prisma.orgMembership.createMany).not.toHaveBeenCalled();
        expect(certifyPaymentPlan).not.toHaveBeenCalled();
    });
});

describe("grantMembership on a staff account's household", () => {
    beforeEach(() => jest.clearAllMocks());

    it.each([
        ['no membership', null, null],
        ['an application waiting for payment', 'NONE', { id: 40, kind: 'INITIAL', status: 'PENDING_PAYMENT' }],
        ['an active membership', 'ACTIVE', null],
    ] as const)('refuses one with %s, writing nothing', async (_label, status, application) => {
        findUnique.mockResolvedValue(status && ({ status } as Membership));
        jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue(application as Awaited<ReturnType<typeof prisma.orgMembershipProcess.findFirst>>);
        jest.mocked(prisma.person.findMany).mockResolvedValueOnce([{ email: `front-desk@${ORG_DOMAIN}` }] as Awaited<ReturnType<typeof prisma.person.findMany>>);

        await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, LIVE_YEAR, status ?? 'NONE')).rejects.toMatchObject({ code: 'wrong_phase', message: STAFF_HOUSEHOLD });
        expect(prisma.orgMembership.createMany).not.toHaveBeenCalled();
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
        expect(createRenewalProcess).not.toHaveBeenCalled();
        expect(certifyPaymentPlan).not.toHaveBeenCalled();
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });
});

describe('grantMembership opening an application', () => {
    beforeEach(() => jest.clearAllMocks());

    it('refuses a household with no lead who has an email, before touching its membership', async () => {
        findUnique.mockResolvedValue(null);
        jest.mocked(hasLeadWithEmail).mockResolvedValueOnce(false);

        await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, LIVE_YEAR, 'NONE')).rejects.toThrow(GRANT_NEEDS_LEAD_EMAIL);
        expect(hasLeadWithEmail).toHaveBeenCalledWith(prisma, 7);
        expect(prisma.orgMembership.createMany).not.toHaveBeenCalled();
        expect(certifyPaymentPlan).not.toHaveBeenCalled();
    });

    it('changes nothing when a deny lands between the pre-check and the row lock', async () => {
        findUnique.mockResolvedValue({ status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>);
        jest.mocked(prisma.orgMembership.findUniqueOrThrow).mockResolvedValue({ id: 3, status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUniqueOrThrow>>);
        jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue(null);
        jest.mocked(prisma.$queryRaw).mockResolvedValue([{ status: 'DENIED' }]);

        await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, LIVE_YEAR, 'NONE')).rejects.toThrow(HOUSEHOLD_CHANGED);
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
        expect(raise).not.toHaveBeenCalled();
    });

    it('refuses when the household has a BLOCKED application, without opening a new one', async () => {
        findUnique.mockResolvedValue({ status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>);
        jest.mocked(prisma.orgMembership.findUniqueOrThrow).mockResolvedValue({ id: 3, status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUniqueOrThrow>>);
        jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue(null);
        jest.mocked(prisma.$queryRaw).mockResolvedValue([{ status: 'NONE' }]);
        jest.mocked(prisma.orgMembershipProcess.findMany).mockResolvedValue([
            { id: 11, kind: 'INITIAL', status: 'BLOCKED' },
        ] as Awaited<ReturnType<typeof prisma.orgMembershipProcess.findMany>>);

        await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, LIVE_YEAR, 'NONE')).rejects.toThrow(/blocked application/);
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
        expect(prisma.orgMembershipProcess.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ orgMembershipId: 3, OR: expect.arrayContaining([expect.objectContaining({ status: 'BLOCKED' })]) }),
        }));
    });

    it('changes nothing when the household went ACTIVE between the pre-check and the row lock', async () => {
        findUnique.mockResolvedValue({ status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>);
        jest.mocked(prisma.orgMembership.findUniqueOrThrow).mockResolvedValue({ id: 3, status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUniqueOrThrow>>);
        jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue(null);
        jest.mocked(prisma.$queryRaw).mockResolvedValue([{ status: 'ACTIVE' }]);
        jest.mocked(prisma.orgMembershipProcess.findMany).mockResolvedValue([]);

        await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, LIVE_YEAR, 'NONE')).rejects.toThrow(HOUSEHOLD_CHANGED);
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('opens an INITIAL application when nothing is open or blocked', async () => {
        findUnique.mockResolvedValue({ status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>);
        jest.mocked(prisma.orgMembership.findUniqueOrThrow).mockResolvedValue({ id: 3, status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUniqueOrThrow>>);
        jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue(null);
        jest.mocked(prisma.$queryRaw).mockResolvedValue([{ status: 'NONE' }]);
        jest.mocked(prisma.orgMembershipProcess.findMany).mockResolvedValue([]);
        jest.mocked(prisma.orgMembershipProcess.create).mockResolvedValue({ id: 12, kind: 'INITIAL', status: 'INTAKE' } as Awaited<ReturnType<typeof prisma.orgMembershipProcess.create>>);

        await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, LIVE_YEAR, 'NONE')).resolves.toMatchObject({ paid: false, opened: true });
        const { data } = jest.mocked(prisma.orgMembershipProcess.create).mock.calls[0][0];
        expect(data).toMatchObject({ kind: 'INITIAL', status: 'INTAKE', membershipYear: expect.any(Number) });
        expect(jest.mocked(prisma.auditLog.create).mock.calls[0][0].data.newData).toMatchObject({ membershipYear: data.membershipYear });
    });

    describe('when another start wins the insert', () => {
        const LOST = Object.assign(new Error('unique'), { code: 'P2002' });
        type Found = Awaited<ReturnType<typeof prisma.orgMembershipProcess.findFirst>>;

        beforeEach(() => {
            findUnique.mockResolvedValue({ status: 'NONE' } as Membership);
            jest.mocked(prisma.orgMembership.findUniqueOrThrow).mockResolvedValue({ id: 3, status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUniqueOrThrow>>);
            jest.mocked(prisma.$queryRaw).mockResolvedValue([{ status: 'NONE' }]);
            jest.mocked(prisma.orgMembershipProcess.findMany).mockResolvedValue([]);
            jest.mocked(prisma.orgMembershipProcess.create).mockRejectedValueOnce(LOST);
        });

        it("returns the winner's application, as one the grant did not open", async () => {
            jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 44, kind: 'INITIAL', status: 'INTAKE' } as Found);
            await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, LIVE_YEAR, 'NONE')).resolves.toMatchObject({ paid: false, opened: false, process: { id: 44 } });
            expect(prisma.auditLog.create).not.toHaveBeenCalled();
        });

        it('fails rather than reporting an application when no winner is found', async () => {
            jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
            await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, LIVE_YEAR, 'NONE')).rejects.toBe(LOST);
        });
    });

    it.each(['NONE', 'ACTIVE'] as const)('inside the renewal window, refuses to open for the year in progress on a %s household', async (status) => {
        jest.useFakeTimers({ now: new Date(Date.UTC(2027, 6, 1)), doNotFake: ['nextTick', 'setImmediate'] });
        try {
            findUnique.mockResolvedValue({ status } as Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>);
            jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue(null);

            await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, 2026, status)).rejects.toMatchObject({ code: 'wrong_phase', message: openingYearChangedMessage('2027-2028') });
            expect(prisma.orgMembership.createMany).not.toHaveBeenCalled();
            expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
            expect(createRenewalProcess).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
    });

    it('refuses to open an application with no membership-year boundary set', async () => {
        findUnique.mockResolvedValue({ status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>);
        jest.mocked(prisma.orgMembership.findUniqueOrThrow).mockResolvedValue({ id: 3, status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUniqueOrThrow>>);
        jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue(null);
        jest.mocked(prisma.boardSettings.findUnique).mockResolvedValueOnce({ orgMembershipYearBoundary: null } as Awaited<ReturnType<typeof prisma.boardSettings.findUnique>>);

        await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, LIVE_YEAR, 'NONE')).rejects.toThrow("Membership year isn't set up yet; contact the Board.");
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });
});

describe('grantMembership on a lapsed ACTIVE household with nothing open', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        findUnique.mockResolvedValue({ status: 'ACTIVE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>);
        jest.mocked(prisma.orgMembership.findUniqueOrThrow).mockResolvedValue({ id: 3, status: 'ACTIVE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUniqueOrThrow>>);
        jest.mocked(prisma.boardSettings.findUnique).mockResolvedValue({ orgMembershipYearBoundary: new Date(Date.UTC(2000, 7, 1)) } as Awaited<ReturnType<typeof prisma.boardSettings.findUnique>>);
        jest.mocked(yearVariantId).mockResolvedValue('gid://variant/live');
    });

    it('opens a renewal for the family to complete, whatever the season', async () => {
        jest.mocked(prisma.orgMembershipProcess.findFirst)
            .mockResolvedValueOnce(null) // nothing in flight
            .mockResolvedValueOnce(null); // not paid for the live year
        jest.mocked(createRenewalProcess).mockResolvedValue({ id: 30, kind: 'RENEWAL', status: 'PENDING_RENEWAL' } as Awaited<ReturnType<typeof createRenewalProcess>>);

        await expect(grantMembership(7, { actorId: 99, reason: 'check' }, LIVE_YEAR, 'ACTIVE')).resolves.toMatchObject({ paid: false, opened: true, process: { id: 30 } });
        expect(createRenewalProcess).toHaveBeenCalledWith(3, expect.any(Number));
    });

    it('refuses to open a renewal while the live year has no store product', async () => {
        jest.useFakeTimers({ now: new Date(Date.UTC(2026, 9, 1)), doNotFake: ['nextTick', 'setImmediate'] });
        try {
            jest.mocked(prisma.orgMembershipProcess.findFirst)
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce(null);
            jest.mocked(yearVariantId).mockResolvedValue(null);

            await expect(grantMembership(7, { actorId: 99, reason: 'check' }, 2026, 'ACTIVE')).rejects.toThrow(
                "No membership product is set for 2026-2027, so the family couldn't pay. Set it in membership settings before opening a renewal.",
            );
            expect(createRenewalProcess).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
    });

    it('refuses a household already paid for the live year', async () => {
        jest.mocked(prisma.orgMembershipProcess.findFirst)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ id: 31 } as Awaited<ReturnType<typeof prisma.orgMembershipProcess.findFirst>>);

        await expect(grantMembership(7, { actorId: 99, reason: 'check' }, LIVE_YEAR, 'ACTIVE')).rejects.toThrow(/already paid for the current membership year/);
        expect(createRenewalProcess).not.toHaveBeenCalled();
    });

    it('opens nothing when a revoke lands between the pre-check and the renewal\'s row lock', async () => {
        jest.mocked(prisma.orgMembershipProcess.findFirst)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);
        jest.mocked(createRenewalProcess).mockResolvedValue(null);

        await expect(grantMembership(7, { actorId: 99, reason: 'check' }, LIVE_YEAR, 'ACTIVE')).rejects.toMatchObject({ code: 'wrong_phase', message: HOUSEHOLD_CHANGED });
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });
});

describe('grantMembership on an application already in flight', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        findUnique.mockResolvedValue({ status: 'ACTIVE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>);
        jest.mocked(prisma.orgMembership.findUniqueOrThrow).mockResolvedValue({ id: 3, status: 'ACTIVE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUniqueOrThrow>>);
    });

    it('maps a payment onto a PENDING_PAYMENT application even while the year has no store product', async () => {
        jest.mocked(yearVariantId).mockResolvedValue(null);
        jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue({ id: 40, kind: 'RENEWAL', status: 'PENDING_PAYMENT' } as Awaited<ReturnType<typeof prisma.orgMembershipProcess.findFirst>>);
        jest.mocked(prisma.orgMembershipProcess.findUniqueOrThrow).mockResolvedValue({ id: 40, kind: 'RENEWAL', status: 'ACTIVE' } as Awaited<ReturnType<typeof prisma.orgMembershipProcess.findUniqueOrThrow>>);

        await expect(grantMembership(7, { actorId: 99, reason: 'paid cash' }, 2026, 'ACTIVE')).resolves.toMatchObject({ paid: true, process: { id: 40 } });
        expect(certifyPaymentPlan).toHaveBeenCalledWith(40, 99, { reason: 'paid cash', year: 2026, acknowledgeYearMismatch: false, grant: true, expectedHouseholdStatus: 'ACTIVE' });
        expect(createRenewalProcess).not.toHaveBeenCalled();
    });

    it('passes the status the Board saw to the certify, which re-checks it under the row lock', async () => {
        jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue({ id: 40, kind: 'RENEWAL', status: 'PENDING_PAYMENT' } as Awaited<ReturnType<typeof prisma.orgMembershipProcess.findFirst>>);
        jest.mocked(certifyPaymentPlan).mockRejectedValueOnce(new PaymentError('wrong_phase', HOUSEHOLD_CHANGED));

        await expect(grantMembership(7, { actorId: 99, reason: 'paid cash' }, 2026, 'ACTIVE')).rejects.toMatchObject({ code: 'wrong_phase', message: HOUSEHOLD_CHANGED });
        expect(certifyPaymentPlan).toHaveBeenCalledWith(40, 99, expect.objectContaining({ expectedHouseholdStatus: 'ACTIVE' }));
    });

    it('applies the first of two grants on the same seen status and refuses the second', async () => {
        jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue({ id: 42, kind: 'INITIAL', status: 'PENDING_PAYMENT' } as Awaited<ReturnType<typeof prisma.orgMembershipProcess.findFirst>>);
        jest.mocked(prisma.orgMembershipProcess.findUniqueOrThrow).mockResolvedValue({ id: 42, kind: 'INITIAL', status: 'ACTIVE' } as Awaited<ReturnType<typeof prisma.orgMembershipProcess.findUniqueOrThrow>>);
        // Both Board members saw NONE; the first grant activates the household.
        findUnique
            .mockResolvedValueOnce({ status: 'NONE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>)
            .mockResolvedValueOnce({ status: 'ACTIVE' } as Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>);

        await expect(grantMembership(7, { actorId: 99, reason: 'paid cash' }, 2026, 'NONE')).resolves.toMatchObject({ paid: true, process: { id: 42 } });
        await expect(grantMembership(7, { actorId: 98, reason: 'paid cash' }, 2026, 'NONE')).rejects.toMatchObject({ code: 'wrong_phase', message: HOUSEHOLD_CHANGED });
        expect(certifyPaymentPlan).toHaveBeenCalledTimes(1);
    });

    it('refuses an application at INTAKE, naming the step', async () => {
        jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue({ id: 41, kind: 'INITIAL', status: 'INTAKE' } as Awaited<ReturnType<typeof prisma.orgMembershipProcess.findFirst>>);

        await expect(grantMembership(7, { actorId: 99, reason: 'comp' }, 2026, 'ACTIVE')).rejects.toThrow(
            "The household's application is at INTAKE; it can be granted once it reaches payment.",
        );
        expect(certifyPaymentPlan).not.toHaveBeenCalled();
    });
});

describe('grantMessage', () => {
    const process = (kind: 'INITIAL' | 'RENEWAL', status: string) => ({ kind, status }) as GrantResult['process'];

    it('says Granted only when a payment was mapped', () => {
        expect(grantMessage({ paid: true, process: process('RENEWAL', 'ACTIVE') })).toBe('Granted: the membership is active.');
        expect(grantMessage({ paid: true, process: process('INITIAL', 'PENDING_BG_CLEARANCE') })).toBe('Granted: the membership activates once the background check clears.');
    });

    it('names an opened renewal or application, never Granted', () => {
        expect(grantMessage({ paid: false, opened: true, process: process('RENEWAL', 'PENDING_RENEWAL') })).toBe('Renewal opened: the family completes it, then grant once it reaches payment.');
        expect(grantMessage({ paid: false, opened: true, process: process('INITIAL', 'INTAKE') })).toBe('Application opened: the family completes it, then grant once it reaches payment.');
        expect(grantMessage({ paid: false, opened: false, process: process('INITIAL', 'INTAKE') })).toBe('Application already open: the family completes it, then grant once it reaches payment.');
    });
});
