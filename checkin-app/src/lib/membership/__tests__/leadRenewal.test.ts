/**
 * @jest-environment node
 */
import prisma from '@/lib/prisma';
import { openRenewalForUser, renewalOffer } from '@/lib/membership/leadRenewal';
import { membershipValidThrough } from '@/lib/orgMembership';
import { raiseDeniedHouseholdActivity } from '@/lib/membership/householdStatus';
import { yearVariantId } from '@/lib/membership/payment';
import { ArchivedHouseholdError, lockLiveHouseholds } from '@/lib/household/archiveGuard';
import { logger } from '@/lib/logger';

jest.mock('@/lib/membership/paymentRows');
jest.mock('@/lib/prisma', () => {
    const db = {
        person: { findUnique: jest.fn() },
        orgMembership: { findUnique: jest.fn() },
        orgMembershipProcess: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
        auditLog: { create: jest.fn() },
        $queryRaw: jest.fn(),
        $transaction: jest.fn((fn: (tx: unknown) => unknown): unknown => fn(db)),
    };
    return { __esModule: true, default: db };
});
jest.mock('@/lib/membership/payment', () => ({
    ...jest.requireActual('@/lib/membership/payment'),
    yearVariantId: jest.fn(),
}));
jest.mock('@/lib/orgMembership', () => ({
    ...jest.requireActual('@/lib/orgMembership'),
    membershipValidThrough: jest.fn(),
}));
jest.mock('@/lib/membership/householdStatus', () => ({
    ...jest.requireActual('@/lib/membership/householdStatus'),
    raiseDeniedHouseholdActivity: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/logger', () => ({ ...jest.requireActual('@/lib/logger'), logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('@/lib/household/archiveGuard', () => ({
    ...jest.requireActual('@/lib/household/archiveGuard'),
    lockLiveHouseholds: jest.fn(),
}));

type Person = Awaited<ReturnType<typeof prisma.person.findUnique>>;
type Membership = Awaited<ReturnType<typeof prisma.orgMembership.findUnique>>;
type Process = Awaited<ReturnType<typeof prisma.orgMembershipProcess.findFirst>>;
type Processes = Awaited<ReturnType<typeof prisma.orgMembershipProcess.findMany>>;
type Created = Awaited<ReturnType<typeof prisma.orgMembershipProcess.create>>;
type Settings = Awaited<ReturnType<typeof prisma.boardSettings.findUnique>>;

const USER = 7;
const HOUSEHOLD = 40;
const MEMBERSHIP = 3;

// Boundary Aug 1: the renewal window opens Jun 1.
const OFF_SEASON = new Date(Date.UTC(2026, 9, 1));
const IN_WINDOW = new Date(Date.UTC(2027, 6, 1));

type Earlier = { id: number; status: string; paidAt: Date | null };

function given(opts: { lead?: boolean; sysadmin?: boolean; status?: string; lockedStatus?: string; paid?: boolean; product?: boolean; open?: { status: string }[]; earlier?: Earlier[] } = {}) {
    const status = opts.status ?? 'ACTIVE';
    jest.mocked(prisma.person.findUnique).mockResolvedValue({ householdId: HOUSEHOLD, isHouseholdLead: opts.lead ?? true, isSysadmin: opts.sysadmin ?? false } as Person);
    jest.mocked(prisma.orgMembership.findUnique).mockResolvedValue({ id: MEMBERSHIP, status } as Membership);
    jest.mocked(prisma.boardSettings.findUnique).mockResolvedValue({ orgMembershipYearBoundary: new Date(Date.UTC(2000, 7, 1)) } as Settings);
    jest.mocked(prisma.orgMembershipProcess.findFirst).mockResolvedValue(opts.paid ? ({ id: 31 } as Process) : null);
    jest.mocked(yearVariantId).mockResolvedValue(opts.product === false ? null : 'gid://variant/live');
    jest.mocked(prisma.$queryRaw).mockResolvedValue([{ status: opts.lockedStatus ?? status }]);
    // The earlier-renewal lookup filters on membershipYear; the open-application check does not.
    jest.mocked(prisma.orgMembershipProcess.findMany).mockImplementation(((args: { where?: { membershipYear?: unknown } }) =>
        Promise.resolve((args.where?.membershipYear ? opts.earlier ?? [] : opts.open ?? []) as Processes)) as unknown as typeof prisma.orgMembershipProcess.findMany);
    jest.mocked(prisma.orgMembershipProcess.updateMany).mockResolvedValue({ count: 1 });
    jest.mocked(prisma.orgMembershipProcess.create).mockResolvedValue({ id: 50, kind: 'RENEWAL', status: 'PENDING_RENEWAL' } as Created);
}

function at(now: Date) {
    jest.useFakeTimers({ now, doNotFake: ['nextTick', 'setImmediate'] });
}

const settledWhere = () => jest.mocked(prisma.orgMembershipProcess.findFirst).mock.calls[0][0]?.where;

beforeEach(() => jest.clearAllMocks());
afterEach(() => jest.useRealTimers());

describe('openRenewalForUser opens a renewal', () => {
    it('for the lead of a lapsed household, for the year in progress', async () => {
        at(OFF_SEASON);
        given();

        await expect(openRenewalForUser(USER)).resolves.toMatchObject({ id: 50, kind: 'RENEWAL', status: 'PENDING_RENEWAL' });
        expect(settledWhere()).toMatchObject({ orgMembershipId: MEMBERSHIP, appliesToYear: 2026 });
        expect(prisma.orgMembershipProcess.create).toHaveBeenCalledWith({ data: { orgMembershipId: MEMBERSHIP, kind: 'RENEWAL', status: 'PENDING_RENEWAL', membershipYear: 2026 } });
        expect(lockLiveHouseholds).toHaveBeenCalledWith(prisma, [HOUSEHOLD]);
        expect(prisma.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ actorId: USER, action: 'CREATE', affectedEntityId: 50 }) });
    });

    it('for the lead of a household in the renewal window with none open, for the coming year', async () => {
        at(IN_WINDOW);
        given();

        await expect(openRenewalForUser(USER)).resolves.toMatchObject({ id: 50 });
        expect(settledWhere()).toMatchObject({ appliesToYear: 2027 });
    });

    it('after the Board closed this window\'s renewal: only a paid year counts as handled', async () => {
        at(IN_WINDOW);
        given();

        await expect(openRenewalForUser(USER)).resolves.toMatchObject({ id: 50 });
        expect(JSON.stringify(settledWhere())).not.toContain('ARCHIVED');
    });
});

describe('openRenewalForUser refuses', () => {
    beforeEach(() => at(OFF_SEASON));

    it('a household member who is not a lead', async () => {
        given({ lead: false });
        await expect(openRenewalForUser(USER)).rejects.toMatchObject({ code: 'not_lead' });
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('a sysadmin who is not a lead of the household', async () => {
        given({ lead: false, sysadmin: true });
        await expect(openRenewalForUser(USER)).rejects.toMatchObject({ code: 'not_lead' });
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('a revoked household', async () => {
        given({ status: 'REVOKED' });
        await expect(openRenewalForUser(USER)).rejects.toMatchObject({ code: 'wrong_phase', message: "Your household isn't an active Treehouse Member, so there is no membership to renew." });
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('a denied household, raising it to the board', async () => {
        given({ status: 'DENIED' });
        await expect(openRenewalForUser(USER)).rejects.toMatchObject({ code: 'denied', message: "Your household can't renew. Please contact the board." });
        expect(raiseDeniedHouseholdActivity).toHaveBeenCalledWith(expect.objectContaining({ householdId: HOUSEHOLD, personId: USER }));
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('a household denied between the pre-check and the row lock', async () => {
        given({ lockedStatus: 'DENIED' });
        await expect(openRenewalForUser(USER)).rejects.toMatchObject({ code: 'denied' });
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('an archived household', async () => {
        given();
        jest.mocked(lockLiveHouseholds).mockRejectedValueOnce(new ArchivedHouseholdError());
        await expect(openRenewalForUser(USER)).rejects.toBeInstanceOf(ArchivedHouseholdError);
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('a household with an application open, without opening a second', async () => {
        given({ open: [{ status: 'PENDING_RENEWAL' }] });
        await expect(openRenewalForUser(USER)).rejects.toMatchObject({ code: 'wrong_phase', message: 'Your household already has an application open. Continue it instead.' });
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('a household whose application is blocked', async () => {
        given({ open: [{ status: 'BLOCKED' }] });
        await expect(openRenewalForUser(USER)).rejects.toMatchObject({ code: 'blocked' });
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('a household already paid for the live year', async () => {
        given({ paid: true });
        await expect(openRenewalForUser(USER)).rejects.toMatchObject({ code: 'wrong_phase', message: 'Your household has already paid for this membership year.' });
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('a year with no store product', async () => {
        given({ product: false });
        await expect(openRenewalForUser(USER)).rejects.toMatchObject({ code: 'wrong_phase', message: "Renewal for 2026-2027 isn't open yet. Please contact the board." });
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });
});

describe("openRenewalForUser and an earlier year's renewal", () => {
    // Boundary Aug 1: inside the window the live year is 2027-28, so an earlier renewal is one for a year before 2027.
    const earlierWhere = () => jest.mocked(prisma.orgMembershipProcess.findMany).mock.calls[0][0]?.where;

    beforeEach(() => at(IN_WINDOW));

    it('closes one still awaiting payment as the system, then opens the coming year', async () => {
        given({ earlier: [{ id: 21, status: 'PENDING_PAYMENT', paidAt: null }] });

        await expect(openRenewalForUser(USER)).resolves.toMatchObject({ id: 50 });
        expect(earlierWhere()).toEqual({ orgMembershipId: MEMBERSHIP, kind: 'RENEWAL', status: { in: expect.arrayContaining(['PENDING_RENEWAL', 'PENDING_EXTERNAL_ACTION', 'PENDING_PAYMENT']) }, membershipYear: { lt: 2027 } });
        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith({
            where: { id: 21, status: 'PENDING_PAYMENT', paidAt: null },
            data: expect.objectContaining({ status: 'ARCHIVED', archivedFromStatus: 'PENDING_PAYMENT' }),
        });
        expect(prisma.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            actorSystem: 'system:renewal-open',
            affectedEntityId: 21,
            oldData: { status: 'PENDING_PAYMENT' },
            newData: { status: 'ARCHIVED', reason: "next year's renewals opened" },
        }) });
        expect(prisma.orgMembershipProcess.create).toHaveBeenCalled();
    });

    it('never closes a renewal opened inside the live window', async () => {
        given({ open: [{ status: 'PENDING_EXTERNAL_ACTION' }] });

        await expect(openRenewalForUser(USER)).rejects.toMatchObject({ code: 'wrong_phase', message: 'Your household already has an application open. Continue it instead.' });
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('leaves one with a payment recorded open, logs it at warn and opens nothing', async () => {
        given({ earlier: [{ id: 21, status: 'PENDING_BG_CLEARANCE', paidAt: new Date('2026-07-01T00:00:00Z') }] });

        await expect(openRenewalForUser(USER)).rejects.toMatchObject({ code: 'wrong_phase', message: 'Your household already has an application open. Continue it instead.' });
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('payment recorded'), MEMBERSHIP, 21);
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
        expect(prisma.orgMembershipProcess.create).not.toHaveBeenCalled();
    });
});

describe('renewalOffer', () => {
    const LAPSED = new Date(Date.UTC(2026, 6, 31));
    const COVERED = new Date(Date.UTC(2027, 6, 31));

    beforeEach(() => at(OFF_SEASON));

    it('offers a lapsed household its renewal', async () => {
        given();
        jest.mocked(membershipValidThrough).mockResolvedValue(LAPSED);
        await expect(renewalOffer(MEMBERSHIP, HOUSEHOLD)).resolves.toEqual({ openable: true, notOpenNotice: null });
    });

    it("tells a lapsed household its renewal isn't open while the year has no store product", async () => {
        given({ product: false });
        jest.mocked(membershipValidThrough).mockResolvedValue(LAPSED);
        await expect(renewalOffer(MEMBERSHIP, HOUSEHOLD)).resolves.toEqual({
            openable: false,
            notOpenNotice: "Renewal for 2026-2027 isn't open yet. Please contact the board.",
        });
        expect(membershipValidThrough).toHaveBeenCalledWith(HOUSEHOLD);
    });

    it('gives a household still covered no notice while the year has no store product', async () => {
        at(IN_WINDOW);
        given({ product: false });
        jest.mocked(membershipValidThrough).mockResolvedValue(COVERED);
        await expect(renewalOffer(MEMBERSHIP, HOUSEHOLD)).resolves.toEqual({ openable: false, notOpenNotice: null });
    });

    it('offers nothing once the household has paid for the live year', async () => {
        given({ paid: true });
        await expect(renewalOffer(MEMBERSHIP, HOUSEHOLD)).resolves.toEqual({ openable: false, notOpenNotice: null });
    });

    it('offers nothing with no membership-year boundary set', async () => {
        given();
        jest.mocked(prisma.boardSettings.findUnique).mockResolvedValue({ orgMembershipYearBoundary: null } as Settings);
        await expect(renewalOffer(MEMBERSHIP, HOUSEHOLD)).resolves.toEqual({ openable: false, notOpenNotice: null });
    });
});
