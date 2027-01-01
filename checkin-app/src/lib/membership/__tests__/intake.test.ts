/**
 * @jest-environment node
 */
/**
 * Unit test for startIntake's race guard: the check+create runs inside
 * a transaction holding a FOR UPDATE lock on the Membership row, so a second
 * in-flight INITIAL process is never created — the tx's own re-check (via `tx`,
 * not the caller's stale pre-tx read) finds the winner and returns it. Mirrors
 * renewal's createRenewalProcess / renewalConcurrency.integration.test.ts intent,
 * as a mocked-prisma unit test.
 */
import { getOwnBackgroundCheck as getOwnBackgroundCheckFn } from '@/lib/membership/checkStarted';
import { getIntakeState, startIntake, saveIntake, submitIntake, IntakeError } from '@/lib/membership/intake';
import { renewalOffer } from '@/lib/membership/leadRenewal';
import { membershipValidThrough } from '@/lib/orgMembership';
import { ArchivedHouseholdError, lockLiveHouseholds } from '@/lib/household/archiveGuard';
import { Prisma } from '@/generated/prisma/client';
import { ORG_DOMAIN } from '@/lib/config';
import { logger, logBackendError } from '@/lib/logger';

const txMembershipProcess = { findMany: jest.fn(), create: jest.fn() };
const txAuditLog = { create: jest.fn() };
const txQueryRaw = jest.fn();
// saveIntake's two person.creates run on a tx client (they pair the create
// with mintPersonId(tx)). Same delegate object as the root mock below,
// so the assertions in this file stay pointed at one place.
// findFirst answers saveIntake's check, under the lock, that the caller still leads.
const mockPerson = { findUnique: jest.fn(), findFirst: jest.fn().mockResolvedValue({ id: 1 }), update: jest.fn(), create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) };
const mockHousehold = { update: jest.fn() };
const txEmergencyContact = { findMany: jest.fn().mockResolvedValue([]), update: jest.fn(), count: jest.fn().mockResolvedValue(0) };
const tx = { $queryRaw: txQueryRaw, person: mockPerson, household: mockHousehold, orgMembershipProcess: txMembershipProcess, auditLog: txAuditLog, emergencyContact: txEmergencyContact };
/** The id txQueryRaw hands back for mintPersonId. */
const MINTED_ID = 2503;

// The archived-household guard has its own tests; here every household is live.
jest.mock("@/lib/household/archiveGuard", () => ({
    ...jest.requireActual("@/lib/household/archiveGuard"),
    lockLiveHouseholds: jest.fn(),
    lockLiveHouseholdsOf: jest.fn(),
}));

jest.mock('@/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock('@/lib/person/mailAliases', () => ({ removeAliasesForSignInEmail: jest.fn() }));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        // A getter, not a direct reference: jest hoists this factory above the
        // `const mockPerson` above, so reading it eagerly is a TDZ error.
        get person() { return mockPerson; },
        get household() { return mockHousehold; },
        orgMembershipProcess: { findFirst: jest.fn(), findUniqueOrThrow: jest.fn(), updateMany: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
        auditLog: { create: jest.fn() },
        volunteerDesignation: { findMany: jest.fn() },
        $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(tx)),
    },
}));

jest.mock('@/lib/membership/external', () => ({ getExternalStatus: jest.fn(), advanceExternalIfComplete: jest.fn() }));
jest.mock('@/lib/membership/checkStarted', () => ({ getOwnBackgroundCheck: jest.fn() }));
// The real conflict check runs, against the tx mock's people and contacts.
jest.mock('@/lib/emergencyContacts/service', () => ({
    upsertPrimaryContact: jest.fn(),
    reconcileAndWarn: jest.fn(jest.requireActual<typeof import('@/lib/emergencyContacts/service')>('@/lib/emergencyContacts/service').reconcileAndWarn),
}));
jest.mock('@/lib/household/leads', () => {
    const actual = jest.requireActual('@/lib/household/leads');
    return { ...actual, addHouseholdLead: jest.fn() };
});
jest.mock('@/lib/membership/renewal', () => ({
    householdApplicationOpenOrBlockedWhere: { OR: [] },
}));
jest.mock('@/lib/membership/leadRenewal', () => ({ renewalOffer: jest.fn().mockResolvedValue({ openable: false, notOpenNotice: null }) }));
jest.mock('@/lib/orgMembership', () => ({
    ...jest.requireActual('@/lib/orgMembership'),
    membershipValidThrough: jest.fn().mockResolvedValue(null),
}));
jest.mock('@/lib/membership/settleHouseholdBg', () => ({ settleAfterEvent: jest.fn() }));
jest.mock('@/lib/membership/householdStatus', () => ({
    ensureHouseholdMembership: jest.fn(),
    lockAndFindDeniedHousehold: jest.fn(),
    raiseDeniedHouseholdActivity: jest.fn(),
}));
jest.mock('@/lib/membership/review', () => ({ applyVolunteerFamilyStatus: jest.fn() }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const prisma = require('@/lib/prisma').default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getExternalStatus } = require('@/lib/membership/external');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { upsertPrimaryContact, reconcileAndWarn } = require('@/lib/emergencyContacts/service');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { addHouseholdLead, HouseholdLeadAgeUnknownError, HouseholdLeadLimitError, HouseholdLeadDeniedError, HouseholdLeadYouthError, MAX_HOUSEHOLD_LEADS } = require('@/lib/household/leads');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { settleAfterEvent } = require('@/lib/membership/settleHouseholdBg');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { applyVolunteerFamilyStatus } = require('@/lib/membership/review');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { advanceExternalIfComplete } = require('@/lib/membership/external');
const getOwnBackgroundCheck = jest.mocked(getOwnBackgroundCheckFn);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ensureHouseholdMembership, raiseDeniedHouseholdActivity } = require('@/lib/membership/householdStatus');

const user = {
    id: 1,
    householdId: 7,
    isSysadmin: false,
    isHouseholdLead: true,
    household: { orgMembership: null },
};

beforeEach(() => {
    jest.clearAllMocks();
    txQueryRaw.mockResolvedValue([{ value: MINTED_ID }]);
    mockPerson.create.mockResolvedValue({ id: MINTED_ID });
    prisma.person.findUnique.mockResolvedValue(user);
    ensureHouseholdMembership.mockResolvedValue({ id: 42, status: 'NONE' });
    prisma.boardSettings.findUnique.mockResolvedValue({ orgMembershipYearBoundary: new Date(Date.UTC(2000, 8, 1)) });
});

describe('startIntake race guard', () => {
    /** The status the FOR UPDATE read sees, then the household's open/blocked applications. */
    function underLock(status: string, open: unknown[]) {
        txQueryRaw.mockResolvedValueOnce([{ status }]);
        txMembershipProcess.findMany.mockResolvedValue(open);
    }

    // The household's leads, as householdHasAdultLead reads them.
    beforeEach(() => mockPerson.findMany.mockResolvedValue([{ dateOfBirth: new Date('1985-03-01'), isDeclaredAdult: false }]));
    afterEach(() => mockPerson.findMany.mockResolvedValue([]));

    describe('a household needs a lead known to be 18 or over', () => {
        it('a household whose only lead is under 18 is refused, and no application opens', async () => {
            underLock('NONE', []);
            prisma.person.findUnique.mockResolvedValue({ ...user, dateOfBirth: new Date('2012-06-01'), isDeclaredAdult: false });
            mockPerson.findMany.mockResolvedValue([{ dateOfBirth: new Date('2012-06-01'), isDeclaredAdult: false }]);

            await expect(startIntake(1)).rejects.toMatchObject({
                code: 'no_adult_lead',
                message: 'A parent or other adult needs to sign up and add you before your household can apply.',
            });
            expect(txMembershipProcess.create).not.toHaveBeenCalled();
        });

        it('a lead of known age beside a lead with no age is refused: the one with no age does not count', async () => {
            underLock('NONE', []);
            prisma.person.findUnique.mockResolvedValue({ ...user, dateOfBirth: new Date('2012-06-01'), isDeclaredAdult: false });
            mockPerson.findMany.mockResolvedValue([{ dateOfBirth: new Date('2012-06-01'), isDeclaredAdult: false }, { dateOfBirth: null, isDeclaredAdult: false }]);

            await expect(startIntake(1)).rejects.toMatchObject({ code: 'no_adult_lead' });
            expect(txMembershipProcess.create).not.toHaveBeenCalled();
        });

        it('a caller with no age on file may start: the form asks for it', async () => {
            underLock('NONE', []);
            prisma.person.findUnique.mockResolvedValue({ ...user, dateOfBirth: null, isDeclaredAdult: false });
            mockPerson.findMany.mockResolvedValue([{ dateOfBirth: null, isDeclaredAdult: false }]);
            txMembershipProcess.create.mockResolvedValue({ id: 105 });

            await expect(startIntake(1)).resolves.toEqual({ id: 105 });
        });

        it('a lead declared over 25 is an adult lead', async () => {
            underLock('NONE', []);
            mockPerson.findMany.mockResolvedValue([{ dateOfBirth: null, isDeclaredAdult: true }]);
            txMembershipProcess.create.mockResolvedValue({ id: 103 });

            await expect(startIntake(1)).resolves.toEqual({ id: 103 });
        });

        it('reads the leads of the caller\'s household', async () => {
            underLock('NONE', []);
            prisma.person.findUnique.mockResolvedValue({ ...user, dateOfBirth: new Date('1985-03-01'), isDeclaredAdult: false });
            txMembershipProcess.create.mockResolvedValue({ id: 104 });

            await startIntake(1);
            expect(mockPerson.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: 7, isHouseholdLead: true } }));
        });
    });

    it('a second in-flight INITIAL start (existing found under the lock) returns the existing process, no duplicate create', async () => {
        const existingProcess = { id: 99, orgMembershipId: 42, kind: 'INITIAL', status: 'INTAKE' };
        underLock('NONE', [existingProcess]);

        const result = await startIntake(1);

        expect(result).toBe(existingProcess);
        // Lock taken before the in-flight check, inside the same transaction.
        expect(txQueryRaw).toHaveBeenCalledTimes(1);
        // No duplicate process/audit row created for the loser of the race.
        expect(txMembershipProcess.create).not.toHaveBeenCalled();
        expect(txAuditLog.create).not.toHaveBeenCalled();
    });

    it('no in-flight process → creates one INTAKE process + audit row inside the same transaction', async () => {
        underLock('NONE', []);
        const created = { id: 100, orgMembershipId: 42, kind: 'INITIAL', status: 'INTAKE' };
        txMembershipProcess.create.mockResolvedValue(created);

        const result = await startIntake(1);

        expect(result).toBe(created);
        expect(ensureHouseholdMembership).toHaveBeenCalledWith(prisma, 7);
        expect(txMembershipProcess.create).toHaveBeenCalledWith({
            data: { orgMembershipId: 42, kind: 'INITIAL', status: 'INTAKE', membershipYear: expect.any(Number) },
        });
        expect(txAuditLog.create).toHaveBeenCalledTimes(1);
    });

    it('stamps the live year on the org day it opens', async () => {
        jest.useFakeTimers({ now: new Date(Date.UTC(2026, 5, 20, 15)), doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'setTimeout'] });
        try {
            underLock('NONE', []);
            txMembershipProcess.create.mockResolvedValue({ id: 101 });

            await startIntake(1);

            expect(txMembershipProcess.create.mock.calls[0][0].data.membershipYear).toBe(2025);
            expect(txAuditLog.create.mock.calls[0][0].data.newData).toMatchObject({ membershipYear: 2025 });
        } finally {
            jest.useRealTimers();
        }
    });

    it('no_boundary: refuses before its transaction when no membership year is set up', async () => {
        prisma.boardSettings.findUnique.mockResolvedValue({ orgMembershipYearBoundary: null });

        await expect(startIntake(1)).rejects.toMatchObject({ code: 'no_boundary', message: "Membership year isn't set up yet; contact the Board." });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('a REVOKED household with nothing open starts a joining application', async () => {
        underLock('REVOKED', []);
        txMembershipProcess.create.mockResolvedValue({ id: 102 });

        await expect(startIntake(1)).resolves.toEqual({ id: 102 });
    });

    it.each([
        ['a member', false],
        ['a sysadmin', true],
    ])('not_lead: %s who is not a household lead', async (_label, isSysadmin) => {
        prisma.person.findUnique.mockResolvedValue({ ...user, isHouseholdLead: false, isSysadmin });

        await expect(startIntake(1)).rejects.toMatchObject({ code: 'not_lead' });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('already_member: an ACTIVE household gets renewals only', async () => {
        underLock('ACTIVE', []);

        await expect(startIntake(1)).rejects.toMatchObject({ code: 'already_member' });
        expect(txMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('denied: a DENIED household is refused and raised to the board', async () => {
        underLock('DENIED', []);

        await expect(startIntake(1)).rejects.toMatchObject({ code: 'denied' });
        expect(txMembershipProcess.create).not.toHaveBeenCalled();
        expect(raiseDeniedHouseholdActivity).toHaveBeenCalledWith(expect.objectContaining({ householdId: 7, personId: 1 }));
    });

    it('blocked: a household with a BLOCKED application cannot re-apply (F-30)', async () => {
        underLock('NONE', [{ id: 50, kind: 'INITIAL', status: 'BLOCKED' }]);

        await expect(startIntake(1)).rejects.toMatchObject({ code: 'blocked' });
        expect(txMembershipProcess.create).not.toHaveBeenCalled();
        expect(raiseDeniedHouseholdActivity).not.toHaveBeenCalled();
    });

    it('renewal_open: a REVOKED household with an open renewal continues it instead', async () => {
        underLock('REVOKED', [{ id: 60, kind: 'RENEWAL', status: 'PENDING_PAYMENT' }]);

        await expect(startIntake(1)).rejects.toMatchObject({ code: 'renewal_open' });
        expect(txMembershipProcess.create).not.toHaveBeenCalled();
    });

    describe('a staff account opens no family application', () => {
        const staff = { email: `front-desk@${ORG_DOMAIN}`, dateOfBirth: null, isDeclaredAdult: true };
        const refusal = {
            code: 'treehouse_account',
            message: "This is a staff account, so it can't apply for a family membership. Sign in with your personal email to apply.",
        };

        it('is refused before a membership row is created', async () => {
            prisma.person.findUnique.mockResolvedValue({ ...user, ...staff, household: { orgMembership: null, householdMembers: [staff] } });

            await expect(startIntake(1)).rejects.toMatchObject(refusal);
            expect(ensureHouseholdMembership).not.toHaveBeenCalled();
            expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('tells a lead with a personal email that the household includes a staff account', async () => {
            const lead = { ...user, email: 'parent@example.com' };
            prisma.person.findUnique.mockResolvedValue({ ...lead, household: { orgMembership: null, householdMembers: [lead, staff] } });

            await expect(startIntake(1)).rejects.toMatchObject({
                code: 'treehouse_account',
                message: "Your household includes a staff account, so it can't apply for a family membership. Contact the Board to sort this out.",
            });
            expect(ensureHouseholdMembership).not.toHaveBeenCalled();
        });

        it('is refused under the lock when the household already has a membership row', async () => {
            underLock('NONE', []);
            prisma.person.findUnique.mockResolvedValue({ ...user, ...staff, household: { orgMembership: { id: 42 }, householdMembers: [staff] } });
            mockPerson.findMany.mockResolvedValue([staff]);

            await expect(startIntake(1)).rejects.toMatchObject(refusal);
            expect(txMembershipProcess.create).not.toHaveBeenCalled();
        });

        it('continues an application already open', async () => {
            const existing = { id: 98, kind: 'INITIAL', status: 'INTAKE' };
            underLock('NONE', [existing]);
            prisma.person.findUnique.mockResolvedValue({ ...user, ...staff, household: { orgMembership: { id: 42 }, householdMembers: [staff] } });
            mockPerson.findMany.mockResolvedValue([staff]);

            await expect(startIntake(1)).resolves.toBe(existing);
        });
    });

    it('archived: an archived household starts no application', async () => {
        underLock('NONE', []);
        (lockLiveHouseholds as jest.Mock).mockRejectedValueOnce(new ArchivedHouseholdError());

        await expect(startIntake(1)).rejects.toBeInstanceOf(ArchivedHouseholdError);
        expect(lockLiveHouseholds).toHaveBeenCalledWith(expect.anything(), [7]);
        expect(txMembershipProcess.create).not.toHaveBeenCalled();
    });

    it('P2002 race loser: a concurrent insert gets past the FOR UPDATE lock, winner found on re-query', async () => {
        const winner = { id: 101, orgMembershipId: 42, kind: 'INITIAL', status: 'INTAKE' };
        const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: '7.8.0' });
        prisma.$transaction.mockRejectedValueOnce(p2002);
        prisma.orgMembershipProcess.findFirst.mockResolvedValue(winner);

        const result = await startIntake(1);

        expect(result).toBe(winner);
    });

    it('P2002 race loser: no winner found on re-query rethrows the original error', async () => {
        const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: '7.8.0' });
        prisma.$transaction.mockRejectedValueOnce(p2002);
        prisma.orgMembershipProcess.findFirst.mockResolvedValue(null);

        await expect(startIntake(1)).rejects.toBe(p2002);
    });
});

describe('getIntakeState', () => {
    it('no_household: participant not found at all', async () => {
        prisma.person.findUnique.mockResolvedValue(null);
        await expect(getIntakeState(1)).rejects.toBeInstanceOf(IntakeError);
    });

    it('household missing (hasHousehold=false) → nothing prefilled, no external lookup', async () => {
        prisma.person.findUnique.mockResolvedValue({ id: 1, householdId: null, household: null });

        const state = await getIntakeState(1);

        expect(state.hasHousehold).toBe(false);
        expect(state.membershipStatus).toBeNull();
        expect(state.process).toBeNull();
        expect(state.external).toBeNull();
        expect(getExternalStatus).not.toHaveBeenCalled();
        expect(state.household).toBeNull();
        expect(state.primaryParent).toBeNull();
        expect(state.secondaryParent).toBeNull();
        expect(state.children).toEqual([]);
    });

    it("returns the caller's own background check as the check-started service reads it", async () => {
        const caller = { id: 1, householdId: null, household: null, isHouseholdLead: false, isSysadmin: false };
        prisma.person.findUnique.mockResolvedValue(caller);
        getOwnBackgroundCheck.mockResolvedValue({ checkStarted: false, deepLinkUrl: 'https://averity.example/consent' });

        const state = await getIntakeState(1);

        expect(getOwnBackgroundCheck).toHaveBeenCalledWith(1);
        expect(state.ownBackgroundCheck).toEqual({ personId: 1, checkStarted: false, deepLinkUrl: 'https://averity.example/consent' });
    });

    it('loads every household member, by id', async () => {
        prisma.person.findUnique.mockResolvedValue({ id: 1, householdId: null, household: null });

        await getIntakeState(1);

        const include = prisma.person.findUnique.mock.calls[0][0].include;
        expect(include.household.include.householdMembers).toEqual({ orderBy: { id: "asc" } });
    });

    it('household with an in-flight process, primary/secondary parents and a child → full prefill + external lookup', async () => {
        const dob = new Date('2000-01-01T00:00:00Z');
        prisma.person.findUnique.mockResolvedValue({
            id: 1,
            householdId: 7,
            household: {
                name: 'Test Household',
                line1: '1 Main St', line2: null, city: 'Austin', state: 'TX', postalCode: '78701',
                householdMembers: [
                    { id: 1, name: 'Primary', email: 'p@x.com', dateOfBirth: dob, allergies: null, isHouseholdLead: true },
                    { id: 2, name: 'Secondary', email: 's@x.com', dateOfBirth: null, allergies: 'peanuts', isHouseholdLead: true },
                    { id: 3, name: 'Kid', email: null, dateOfBirth: null, allergies: null, isHouseholdLead: false },
                ],
                orgMembership: {
                    status: 'NONE',
                    processes: [
                        { id: 10, kind: 'INITIAL', status: 'ACTIVE' },
                        { id: 11, kind: 'INITIAL', status: 'INTAKE' },
                    ],
                },
                emergencyContacts: [{ name: 'Aunt', phone: '555-555-2000', email: 'a@x.com' }],
            },
        });
        getExternalStatus.mockResolvedValue({ contractSigned: false, contractStarted: false, checkStarted: false, bgCleared: false, deepLinkUrl: null });

        const state = await getIntakeState(1);

        expect(state.hasHousehold).toBe(true);
        expect(state.membershipStatus).toBe('NONE');
        // Highest-id non-ACTIVE process wins over the ACTIVE one.
        expect(state.process).toEqual({ householdId: 7, id: 11, kind: 'INITIAL', status: 'INTAKE' });
        expect(getExternalStatus).toHaveBeenCalledWith(expect.objectContaining({ id: 11 }));
        expect(state.primaryParent?.id).toBe(1);
        expect(state.primaryParent?.dob).toBe('2000-01-01');
        expect(state.secondaryParent?.id).toBe(2);
        expect(state.children).toHaveLength(1);
        expect(state.children[0].id).toBe(3);
        expect(state.household?.emergencyContactName).toBe('Aunt');
    });

    it('a household whose only lead is under 18 has no adult lead', async () => {
        prisma.person.findUnique.mockResolvedValue({
            id: 1,
            householdId: 7,
            isHouseholdLead: true,
            household: {
                name: 'Youth Household',
                householdMembers: [{ id: 1, name: 'Teen', email: 't@x.com', dateOfBirth: new Date('2011-04-01'), isDeclaredAdult: false, allergies: null, isHouseholdLead: true }],
                orgMembership: null,
                emergencyContacts: [],
            },
        });

        const state = await getIntakeState(1);

        expect(state.isLead).toBe(true);
        expect(state.hasAdultLead).toBe(false);
    });

    it("a non-lead member gets names and the address, but no ages, allergies, emails or emergency contact", async () => {
        prisma.person.findUnique.mockResolvedValue({
            id: 3,
            householdId: 7,
            isSysadmin: false,
            household: {
                name: 'Test Household',
                line1: '1 Main St', line2: null, city: 'Austin', state: 'TX', postalCode: '78701',
                householdMembers: [
                    { id: 1, name: 'Primary', email: 'p@x.com', dateOfBirth: new Date('1980-01-01'), allergies: null, isHouseholdLead: true },
                    { id: 3, name: 'Kid', email: null, dateOfBirth: new Date('2010-01-01'), allergies: 'peanuts', isHouseholdLead: false },
                ],
                orgMembership: { status: 'ACTIVE', processes: [] },
                emergencyContacts: [{ name: 'Aunt', phone: '555-555-2000', email: 'a@x.com' }],
            },
        });

        const state = await getIntakeState(3);

        expect(state.isLead).toBe(false);
        expect(state.hasAdultLead).toBe(true);
        expect(state.hasEmergencyContact).toBe(true);
        expect(state.household).toEqual(expect.objectContaining({
            name: 'Test Household', line1: '1 Main St', city: 'Austin',
            emergencyContactName: null, emergencyContactPhone: null, emergencyContactEmail: null,
        }));
        expect(state.secondaryParent).toEqual({ id: 1, name: 'Primary', email: null, dob: null, over25: false, allergies: null });
        expect(state.children).toEqual([{ id: 3, name: 'Kid', email: null, dob: null, over25: false, allergies: null }]);
    });

    it('a sysadmin who is not a lead gets only names and the address, like any member', async () => {
        prisma.person.findUnique.mockResolvedValue({
            id: 3,
            householdId: 7,
            isSysadmin: true,
            household: {
                name: 'Test Household',
                line1: '1 Main St', line2: null, city: 'Austin', state: 'TX', postalCode: '78701',
                householdMembers: [
                    { id: 1, name: 'Primary', email: 'p@x.com', dateOfBirth: new Date('1980-01-01'), allergies: 'dust', isHouseholdLead: true },
                    { id: 3, name: 'Admin', email: 'admin@x.com', dateOfBirth: new Date('1985-01-01'), allergies: null, isHouseholdLead: false },
                ],
                orgMembership: { status: 'ACTIVE', processes: [] },
                emergencyContacts: [{ name: 'Aunt', phone: '555-555-2000', email: 'a@x.com' }],
            },
        });

        const state = await getIntakeState(3);

        expect(state.isLead).toBe(false);
        expect(state.household).toEqual(expect.objectContaining({ emergencyContactName: null, emergencyContactPhone: null }));
        expect(state.secondaryParent).toEqual({ id: 1, name: 'Primary', email: null, dob: null, over25: false, allergies: null });
        expect(state.children).toEqual([{ id: 3, name: 'Admin', email: null, dob: null, over25: false, allergies: null }]);
    });

    const activeHousehold = (lead: boolean) => prisma.person.findUnique.mockResolvedValue({
        id: 1,
        householdId: 7,
        household: {
            name: 'H', line1: null, line2: null, city: null, state: null, postalCode: null,
            householdMembers: [{ id: 1, name: 'P', email: null, dateOfBirth: null, allergies: null, isHouseholdLead: lead }],
            orgMembership: { id: 3, householdId: 7, status: 'ACTIVE', processes: [{ id: 5, kind: 'INITIAL', status: 'ACTIVE' }] },
            emergencyContacts: [],
        },
    });

    it.each([
        ['a lead', true, true, true],
        ['a lead, while the renewal cannot open', true, false, false],
        ['a non-lead', false, true, false],
    ])('an ACTIVE household with nothing open: mayOpenRenewal for %s', async (_who, lead, openable, offered) => {
        jest.mocked(renewalOffer).mockResolvedValueOnce({ openable, notOpenNotice: null });
        activeHousehold(lead);

        const state = await getIntakeState(1);

        expect(renewalOffer).toHaveBeenCalledWith(3, 7);
        expect(state.mayOpenRenewal).toBe(offered);
        expect(state.renewalNotOpenNotice).toBeNull();
    });

    it("an ACTIVE lapsed household whose renewal can't open yet carries the notice", async () => {
        jest.mocked(renewalOffer).mockResolvedValueOnce({ openable: false, notOpenNotice: "Renewal for 2026-2027 isn't open yet. Please contact the board." });
        activeHousehold(true);

        const state = await getIntakeState(1);

        expect(state.mayOpenRenewal).toBe(false);
        expect(state.renewalNotOpenNotice).toBe("Renewal for 2026-2027 isn't open yet. Please contact the board.");
    });

    it.each([
        ['past its valid-through date', new Date('2000-01-01'), true],
        ['still covered', new Date('2999-01-01'), false],
        ['with no valid-through date', null, false],
    ])('an ACTIVE household %s: membershipLapsed follows its coverage date', async (_when, validThrough, expected) => {
        jest.mocked(membershipValidThrough).mockResolvedValueOnce(validThrough);
        activeHousehold(true);

        const state = await getIntakeState(1);

        expect(membershipValidThrough).toHaveBeenCalledWith(7);
        expect(state.membershipLapsed).toBe(expected);
    });

    it('a household that is not ACTIVE is never read as lapsed', async () => {
        prisma.person.findUnique.mockResolvedValue({ id: 1, householdId: null, household: null });

        const state = await getIntakeState(1);

        expect(state.membershipLapsed).toBe(false);
        expect(membershipValidThrough).not.toHaveBeenCalled();
    });

    const pendingPayment = (lead: boolean) => prisma.person.findUnique.mockResolvedValue({
        id: 1,
        householdId: 7,
        household: {
            name: 'H', line1: null, line2: null, city: null, state: null, postalCode: null,
            householdMembers: [
                { id: 1, name: 'P', email: null, dateOfBirth: null, allergies: null, isHouseholdLead: lead },
                { id: 2, name: 'Q', email: null, dateOfBirth: null, allergies: null, isHouseholdLead: true },
            ],
            orgMembership: { id: 3, householdId: 7, status: 'NONE', processes: [{ id: 5, kind: 'INITIAL', status: 'PENDING_PAYMENT', isPaymentPlanRequested: true }] },
            emergencyContacts: [],
        },
    });

    it("a lead sees whether the household asked for a scholarship or payment plan", async () => {
        pendingPayment(true);

        const state = await getIntakeState(1);

        expect(state.process).toEqual({ householdId: 7, id: 5, kind: 'INITIAL', status: 'PENDING_PAYMENT', isPaymentPlanRequested: true });
    });

    it("a non-lead gets the process without the scholarship or payment-plan request", async () => {
        pendingPayment(false);

        const state = await getIntakeState(1);

        expect(state.process).toEqual({ householdId: 7, id: 5, kind: 'INITIAL', status: 'PENDING_PAYMENT' });
        expect(state.process).not.toHaveProperty('isPaymentPlanRequested');
    });

    it('every process ACTIVE → process is null, no external lookup', async () => {
        prisma.person.findUnique.mockResolvedValue({
            id: 1,
            householdId: 7,
            household: {
                name: 'H', line1: null, line2: null, city: null, state: null, postalCode: null,
                householdMembers: [{ id: 1, name: 'P', email: null, dateOfBirth: null, allergies: null, isHouseholdLead: true }],
                orgMembership: { status: 'ACTIVE', processes: [{ id: 5, kind: 'INITIAL', status: 'ACTIVE' }] },
                emergencyContacts: [],
            },
        });

        const state = await getIntakeState(1);

        expect(state.process).toBeNull();
        expect(getExternalStatus).not.toHaveBeenCalled();
    });
});

describe('saveIntake', () => {
    const baseUser = {
        id: 1,
        householdId: 7,
        isSysadmin: false,
        isHouseholdLead: true,
        household: {
            name: 'H',
            line1: null, line2: null, city: null, state: null, postalCode: null,
            householdMembers: [{ id: 1, isHouseholdLead: true }, { id: 4, isHouseholdLead: false }],
            orgMembership: null,
            emergencyContacts: [],
        },
    };

    beforeEach(() => {
        prisma.person.findUnique.mockResolvedValue(baseUser);
        getExternalStatus.mockResolvedValue(null);
        prisma.volunteerDesignation.findMany.mockResolvedValue([{ email: 'volunteer@gmail.com' }]);
        // The read of the members under the lock finds those the save loaded; other reads find nobody.
        mockPerson.findMany.mockImplementation(async (args: { select?: { ageToCome?: boolean } }) => {
            if (!args.select?.ageToCome) return [];
            const loaded = await mockPerson.findUnique.mock.results.at(-1)?.value;
            return loaded.household.householdMembers.map((m: { id: number }) => (m.id === loaded.id ? { ...m, ...loaded } : m));
        });
    });
    afterAll(() => mockPerson.findMany.mockResolvedValue([]));

    it('saves nothing for an archived household', async () => {
        (lockLiveHouseholds as jest.Mock).mockRejectedValueOnce(new ArchivedHouseholdError());
        await expect(saveIntake(1, { household: { line1: '1 Main St' } })).rejects.toBeInstanceOf(ArchivedHouseholdError);
        expect(lockLiveHouseholds).toHaveBeenCalledWith(expect.anything(), [7]);
        expect(mockPerson.update).not.toHaveBeenCalled();
    });

    describe('age fields', () => {
        const youthDob = new Date(new Date().getFullYear() - 14, 0, 1);
        const asYouth = { ...baseUser, dateOfBirth: youthDob };
        const declared = { dob: '', over25: true };

        beforeEach(() => mockPerson.update.mockClear());

        it.each([
            ['primary parent', { primaryParent: declared }],
            ['second parent', { secondaryParent: { id: 1, ...declared } }],
            ['child', { children: [{ id: 1, dob: '' }] }],
        ])('leaves a youth\'s own record unwritten when named as the %s, and says so', async (_section, input) => {
            prisma.person.findUnique.mockResolvedValue(asYouth);
            const { rejections } = await saveIntake(1, input);
            expect(mockPerson.update).not.toHaveBeenCalled();
            expect(rejections).toEqual([expect.objectContaining({ section: 'primaryParent', code: 'youth' })]);
        });

        it('still saves the rest of a youth\'s form', async () => {
            prisma.person.findUnique.mockResolvedValue(asYouth);
            await saveIntake(1, { primaryParent: declared, children: [{ id: 4, name: 'Kid' }] });
            expect(mockPerson.update).toHaveBeenCalledTimes(1);
            expect(mockPerson.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 4 } }));
        });

        it('stores no declaration beside the primary parent\'s date on file', async () => {
            prisma.person.findUnique.mockResolvedValue({ ...baseUser, dateOfBirth: new Date(new Date().getFullYear() - 22, 0, 1) });
            await saveIntake(1, { primaryParent: { over25: true } });
            expect(mockPerson.update.mock.calls[0][0].data).toEqual({ isDeclaredAdult: false });
        });

        it('stores no declaration beside the second parent\'s date on file', async () => {
            prisma.person.findUnique.mockResolvedValue({
                ...baseUser,
                household: { ...baseUser.household, householdMembers: [{ id: 1, isHouseholdLead: true }, { id: 4, isHouseholdLead: false, dateOfBirth: youthDob }] },
            });
            await saveIntake(1, { secondaryParent: { id: 4, over25: true } });
            expect(mockPerson.update.mock.calls[0][0].data).toEqual({ isDeclaredAdult: false });
        });

        it('reports nothing when a youth\'s form resends their record unchanged', async () => {
            prisma.person.findUnique.mockResolvedValue({ ...asYouth, name: 'Youth Lead', allergies: null });
            const { rejections } = await saveIntake(1, {
                primaryParent: { name: 'Youth Lead', dob: youthDob.toISOString().slice(0, 10), over25: false, allergies: null },
            });
            expect(mockPerson.update).not.toHaveBeenCalled();
            expect(rejections).toEqual([]);
        });

        it.each([
            ['name', { name: 'New Name' }],
            ['date', { dob: '2000-01-01' }],
            ['allergies', { allergies: 'peanuts' }],
        ])('reports a youth changing their own %s', async (_field, change) => {
            prisma.person.findUnique.mockResolvedValue({ ...asYouth, name: 'Youth Lead', allergies: null });
            const { rejections } = await saveIntake(1, { primaryParent: change });
            expect(mockPerson.update).not.toHaveBeenCalled();
            expect(rejections).toEqual([expect.objectContaining({ code: 'youth' })]);
        });

        it('reports a youth once when the form names them in two sections', async () => {
            prisma.person.findUnique.mockResolvedValue(asYouth);
            const { rejections } = await saveIntake(1, { primaryParent: declared, secondaryParent: { id: 1, ...declared } });
            expect(rejections).toHaveLength(1);
        });

        it('still saves a youth\'s household address', async () => {
            prisma.person.findUnique.mockResolvedValue(asYouth);
            mockHousehold.update.mockClear();
            await saveIntake(1, { household: { line1: '1 Main St' }, primaryParent: declared });
            expect(mockHousehold.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { line1: '1 Main St' } });
        });

        describe('second parent with a date on file', () => {
            const withSecond = (dateOfBirth: Date | null) => ({
                ...baseUser,
                household: { ...baseUser.household, householdMembers: [{ id: 1, isHouseholdLead: true }, { id: 4, isHouseholdLead: true, dateOfBirth }] },
            });

            it.each([[null], ['']])('refuses replacing an under-18 date with a declaration (dob %j), saving nothing', async (dob) => {
                prisma.person.findUnique.mockResolvedValue(withSecond(youthDob));
                await expect(saveIntake(1, { secondaryParent: { id: 4, dob, over25: true } })).rejects.toMatchObject({
                    code: 'under_18_declared',
                    fields: ['secondaryParent'],
                });
                expect(mockPerson.update).not.toHaveBeenCalled();
            });

            it('refuses an age group sent in place of an age, writing none', async () => {
                prisma.person.findUnique.mockResolvedValue(withSecond(null));
                await saveIntake(1, { secondaryParent: { id: 4, dob: null, over25: false, ageToCome: 'ADULT' } as never });
                for (const [{ data }] of mockPerson.update.mock.calls) expect(data).not.toHaveProperty('ageToCome');
            });

            it('accepts a declaration for a second parent with no age on file', async () => {
                prisma.person.findUnique.mockResolvedValue(withSecond(null));
                await saveIntake(1, { secondaryParent: { id: 4, dob: null, over25: true } });
                expect(mockPerson.update.mock.calls[0][0].data).toEqual({ dateOfBirth: null, isDeclaredAdult: true, ageToCome: null });
            });

            it('accepts a declaration replacing a date of 18 or over', async () => {
                prisma.person.findUnique.mockResolvedValue(withSecond(new Date(new Date().getFullYear() - 22, 0, 1)));
                await saveIntake(1, { secondaryParent: { id: 4, dob: null, over25: true } });
                expect(mockPerson.update.mock.calls[0][0].data).toEqual({ dateOfBirth: null, isDeclaredAdult: true, ageToCome: null });
            });
        });
    });

    describe('an age on file', () => {
        const adultDob = new Date(new Date().getFullYear() - 22, 0, 1);
        const childDob = new Date(new Date().getFullYear() - 9, 0, 1);
        const onFile = {
            ...baseUser,
            dateOfBirth: adultDob,
            isDeclaredAdult: false,
            household: {
                ...baseUser.household,
                householdMembers: [
                    { id: 1, isHouseholdLead: true, dateOfBirth: adultDob, isDeclaredAdult: false },
                    { id: 4, isHouseholdLead: true, dateOfBirth: adultDob, isDeclaredAdult: false },
                    { id: 5, isHouseholdLead: false, dateOfBirth: childDob, isDeclaredAdult: false },
                ],
            },
        };

        beforeEach(() => {
            mockPerson.update.mockClear();
            prisma.person.findUnique.mockResolvedValue(onFile);
        });

        it.each([
            ['the lead clears their date with nothing declared', { primaryParent: { dob: '', over25: false } }, 'primaryParent'],
            ['a child\'s date is cleared', { children: [{ id: 5, dob: '' }] }, 'children'],
            ['the second parent\'s date is cleared', { secondaryParent: { id: 4, dob: null, over25: false } }, 'secondaryParent'],
        ])('is refused when %s, saving nothing', async (_case, input, field) => {
            await expect(saveIntake(1, input)).rejects.toMatchObject({
                code: 'age_required',
                message: 'Enter a date of birth, or tick "over 25" for an adult. Everyone needs an age on file.',
                fields: [field],
            });
            expect(mockPerson.update).not.toHaveBeenCalled();
        });

        it('saves a date changed to another valid date', async () => {
            await saveIntake(1, { primaryParent: { dob: '2003-05-04', over25: false }, children: [{ id: 5, dob: '2016-02-03' }] });
            expect(mockPerson.update.mock.calls[0][0].data).toEqual({ dateOfBirth: new Date('2003-05-04T00:00:00Z'), isDeclaredAdult: false, ageToCome: null });
            expect(mockPerson.update.mock.calls[1][0].data).toEqual({ dateOfBirth: new Date('2016-02-03T00:00:00Z'), isDeclaredAdult: false, ageToCome: null });
        });

        it('saves a date replaced with "over 25"', async () => {
            await saveIntake(1, { primaryParent: { dob: '', over25: true } });
            expect(mockPerson.update.mock.calls[0][0].data).toEqual({ dateOfBirth: null, isDeclaredAdult: true, ageToCome: null });
        });
    });

    // Designated addresses are set on a person only by the board.
    it('refuses a new second parent with a designated address, saving nothing', async () => {
        await expect(saveIntake(1, {
            household: { line1: '1 Main St' },
            secondaryParent: { name: 'New Parent', email: 'Volun.teer+x@gmail.com' },
        })).rejects.toMatchObject({
            code: 'email_designated',
            fields: ['secondaryParent'],
            message: "That email address can't be added here. To use it, contact the board.",
        });
        expect(prisma.household.update).not.toHaveBeenCalled();
        expect(prisma.person.create).not.toHaveBeenCalled();
    });

    it('refuses a new child with a designated address, saving nothing', async () => {
        await expect(saveIntake(1, {
            children: [{ name: 'Kid', email: 'VOLUNTEER@googlemail.com' }],
        })).rejects.toMatchObject({ code: 'email_designated', fields: ['children'] });
        expect(prisma.person.create).not.toHaveBeenCalled();
    });

    it('refuses a taken email for new people without confirming anyone holds it; other unique violations stay unexpected', async () => {
        const violation = (target: string[]) => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: '7.8.0', meta: { target } });
        const input = {
            secondaryParent: { name: 'New Parent', email: 'parent@example.com', over25: true },
            children: [{ name: 'Kid', email: 'kid@example.com', dob: '2015-01-01' }, { name: 'Kid Two', email: 'two@example.com', dob: '2015-01-01' }, { name: 'No Email', dob: '2015-01-01' }],
        };

        prisma.person.create.mockRejectedValueOnce(violation(['email']));
        await expect(saveIntake(1, input)).rejects.toMatchObject({
            code: 'email_in_use',
            fields: ['secondaryParent', 'children'],
            message: expect.stringContaining('If they already have an account'),
        });

        const other = violation(['id']);
        prisma.person.create.mockRejectedValueOnce(other);
        await expect(saveIntake(1, input)).rejects.toBe(other);
    });

    it('no_household when the caller has no participant row', async () => {
        prisma.person.findUnique.mockResolvedValue(null);
        await expect(saveIntake(1, {})).rejects.toBeInstanceOf(IntakeError);
    });

    it('not_lead when the caller is not a household lead', async () => {
        prisma.person.findUnique.mockResolvedValue({ ...baseUser, isHouseholdLead: false });
        await expect(saveIntake(1, {})).rejects.toMatchObject({ code: 'not_lead' });
    });

    it('not_lead when the caller stops leading before the save takes the household lock, writing nothing', async () => {
        mockPerson.findFirst.mockResolvedValueOnce(null);
        await expect(saveIntake(1, {
            household: { line1: '1 Main St', emergencyContactName: 'Aunt May' },
            primaryParent: { name: 'Me' },
            children: [{ name: 'New Kid', dob: '2015-01-01' }],
        })).rejects.toMatchObject({ code: 'not_lead', message: 'Only a household lead can manage the membership application.' });
        expect(mockPerson.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 1, householdId: 7, isHouseholdLead: true } }));
        expect(prisma.household.update).not.toHaveBeenCalled();
        expect(upsertPrimaryContact).not.toHaveBeenCalled();
        expect(mockPerson.update).not.toHaveBeenCalled();
        expect(mockPerson.create).not.toHaveBeenCalled();
    });

    it('normalized address data updates the household; emergency-contact fields upsert the primary contact', async () => {
        await saveIntake(1, {
            household: { line1: ' 1 Main St ', emergencyContactName: 'Aunt May', emergencyContactPhone: '555-555-2000' },
        });

        expect(prisma.household.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { line1: '1 Main St' } });
        expect(upsertPrimaryContact).toHaveBeenCalledWith(tx, 7, {
            name: 'Aunt May',
            phone: '555-555-2000',
            email: undefined,
        });
        expect(reconcileAndWarn).toHaveBeenCalledWith(tx, 7);
    });

    describe('a new child who matches an emergency contact', () => {
        const contact = { id: 31, householdId: 7, name: 'Aunt May', phone: '555-555-2000', email: 'may@example.com', relationship: null, priority: 0, conflictParticipantId: null, conflictedAt: null };
        // The household's people as read after the save, the new child among them.
        const withChild = (child: { name: string; email?: string }) =>
            mockPerson.findMany.mockResolvedValue([{ id: 1, name: 'Lead', email: null, phone: null }, { id: MINTED_ID, name: child.name, email: child.email ?? null, phone: null }]);
        afterEach(() => mockPerson.findMany.mockResolvedValue([]));

        it.each([
            ['name', { name: 'Aunt May', dob: '2015-01-01' }],
            ['email', { name: 'Junior', email: 'MAY@example.com', dob: '2015-01-01' }],
        ])('flags the contact and warns when the child shares its %s', async (_key, child: { name: string; email?: string; dob: string }) => {
            txEmergencyContact.findMany.mockResolvedValueOnce([contact]);
            withChild(child);

            const { warning } = await saveIntake(1, { children: [child] });

            expect(txEmergencyContact.update).toHaveBeenCalledWith({
                where: { id: 31 },
                data: { conflictParticipantId: MINTED_ID, conflictedAt: expect.any(Date) },
            });
            expect(warning).toMatchObject({
                code: 'EMERGENCY_CONTACT_CONFLICT',
                householdId: 7,
                conflictedContactIds: [31],
                hasValidContact: false,
                message: expect.stringContaining('no valid emergency contact'),
            });
        });

        it('returns no warning when the child matches no contact', async () => {
            txEmergencyContact.findMany.mockResolvedValueOnce([contact]);
            withChild({ name: 'Junior' });

            const { warning } = await saveIntake(1, { children: [{ name: 'Junior', dob: '2015-01-01' }] });

            expect(txEmergencyContact.update).not.toHaveBeenCalled();
            expect(warning).toBeNull();
        });
    });

    it('no address keys and no emergency-contact keys → neither household.update nor upsertPrimaryContact is called', async () => {
        await saveIntake(1, { household: {} });

        expect(prisma.household.update).not.toHaveBeenCalled();
        expect(upsertPrimaryContact).not.toHaveBeenCalled();
    });

    it('updates the primary parent (the caller)', async () => {
        await saveIntake(1, { primaryParent: { name: 'New Name' } });

        expect(prisma.person.update).toHaveBeenCalledWith({
            where: { id: 1 },
            data: { name: 'New Name' },
        });
    });

    // A submitted-but-blank name is rejected, not
    // silently dropped — this is the caller's own name, always required.
    it('rejects blanking the primary parent (caller) name', async () => {
        await expect(saveIntake(1, { primaryParent: { name: '   ' } })).rejects.toMatchObject({ code: 'name_required' });
        expect(prisma.person.update).not.toHaveBeenCalled();
    });

    it('trims the primary parent name on write', async () => {
        await saveIntake(1, { primaryParent: { name: '  Trimmed  ' } });
        expect(prisma.person.update).toHaveBeenCalledWith({
            where: { id: 1 },
            data: { name: 'Trimmed' },
        });
    });

    // Intake funnels DoB through the same guard as every other interactive path, so
    // signup cannot persist an exact DoB for a 26+ person and rely on the nightly cron.
    it('strips a 26+ DoB at signup and declares the person an adult', async () => {
        prisma.person.create.mockResolvedValue({ id: 55 });

        await saveIntake(1, {
            primaryParent: { dob: '1985-04-01' },
            secondaryParent: { name: 'New Parent', dob: '1980-02-02' },
        });

        expect(prisma.person.update).toHaveBeenCalledWith({
            where: { id: 1 },
            data: { dateOfBirth: null, isDeclaredAdult: true, ageToCome: null },
        });
        expect(prisma.person.create).toHaveBeenCalledWith({
            data: { id: MINTED_ID, householdId: 7, name: 'New Parent', dateOfBirth: null, isDeclaredAdult: true, ageToCome: null, allergies: null },
        });
    });

    // One calendar-date convention across every DoB writer. A DoB stored at
    // any other time of day fails SQL age filters cut at UTC midnight.
    it('stores a kept DoB at UTC midnight', async () => {
        const childBirthYear = new Date().getUTCFullYear() - 12;

        await saveIntake(1, { children: [{ id: 4, dob: `${childBirthYear}-05-04` }] });

        expect(prisma.person.update).toHaveBeenCalledWith({
            where: { id: 4 },
            data: { dateOfBirth: new Date(`${childBirthYear}-05-04T00:00:00.000Z`), isDeclaredAdult: false, ageToCome: null },
        });
    });

    it('secondary parent already a household member → update + addHouseholdLead', async () => {
        await saveIntake(1, { secondaryParent: { id: 4, name: 'Existing Parent' } });

        expect(prisma.person.update).toHaveBeenCalledWith({
            where: { id: 4 },
            data: { name: 'Existing Parent' },
        });
        expect(addHouseholdLead).toHaveBeenCalledWith(tx, 7, 4);
    });

    it('secondary parent is new → create + addHouseholdLead', async () => {
        prisma.person.create.mockResolvedValue({ id: 55 });

        await saveIntake(1, { secondaryParent: { name: 'New Parent', email: 'NEW@X.com', over25: true } });

        expect(prisma.person.create).toHaveBeenCalledWith({
            data: { id: MINTED_ID, householdId: 7, name: 'New Parent', email: 'new@x.com', isDeclaredAdult: true, ageToCome: null, allergies: null },
        });
        expect(addHouseholdLead).toHaveBeenCalledWith(tx, 7, 55);
    });

    it.each([
        ['second parent', { secondaryParent: { name: 'New Parent', email: 'new@x.com' } }],
        ['child', { children: [{ name: 'New Kid', dob: '2015-01-01' }] }],
    ])("refuses adding a new %s to a Treehouse account's household, creating nobody", async (_who, input) => {
        mockPerson.findMany.mockResolvedValue([{ email: 'front-desk@innovationtreehouse.org' }]);
        await expect(saveIntake(1, input)).rejects.toMatchObject({ code: 'treehouse_account' });
        expect(mockPerson.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ householdId: 7 }) }));
        expect(prisma.person.create).not.toHaveBeenCalled();
    });

    it.each([
        ['second parent', { secondaryParent: { name: 'New Parent', email: 'parent@innovationtreehouse.org' } }, 'secondaryParent'],
        ['child', { children: [{ name: 'New Kid', dob: '2015-01-01', email: 'kid@innovationtreehouse.org' }] }, 'children'],
    ])("refuses adding a new %s with a Treehouse address, creating nobody", async (_who, input, field) => {
        await expect(saveIntake(1, input)).rejects.toMatchObject({ code: 'treehouse_account', fields: [field] });
        expect(prisma.person.create).not.toHaveBeenCalled();
    });

    it('rejects blanking an existing secondary parent name on update', async () => {
        await expect(saveIntake(1, { secondaryParent: { id: 4, name: '   ' } })).rejects.toMatchObject({ code: 'name_required' });
        expect(prisma.person.update).not.toHaveBeenCalled();
    });

    // The create-path sibling: a whitespace-only name must be treated like no
    // name at all — falling through to the existing name-required rejection
    // (soft, not thrown) rather than creating a blank-named person.
    it('a whitespace-only new secondary parent name falls through to the name-required rejection', async () => {
        const result = await saveIntake(1, { secondaryParent: { name: '   ', email: 'new@x.com' } });

        expect(prisma.person.create).not.toHaveBeenCalled();
        expect(result.rejections).toEqual([
            {
                section: 'secondaryParent',
                code: 'name_required',
                message: expect.stringContaining('name is required'),
            },
        ]);
    });

    it.each([
        ['an age', { over25: true }],
        ['allergies', { allergies: 'bees' }],
    ])('a new secondary parent with only %s is reported, not created', async (_detail, details) => {
        const result = await saveIntake(1, { secondaryParent: { name: '', ...details } });

        expect(prisma.person.create).not.toHaveBeenCalled();
        expect(result.rejections).toEqual([expect.objectContaining({ section: 'secondaryParent', code: 'name_required' })]);
    });

    it('a wholly empty new secondary parent is ignored without a rejection', async () => {
        const result = await saveIntake(1, { secondaryParent: { name: '', dob: null, over25: false, allergies: null } });
        expect(prisma.person.create).not.toHaveBeenCalled();
        expect(result.rejections).toEqual([]);
    });

    it('addHouseholdLead hitting the per-household cap is recorded as a rejection, not thrown', async () => {
        addHouseholdLead.mockRejectedValue(new HouseholdLeadLimitError(7));

        const result = await saveIntake(1, { secondaryParent: { id: 4, name: 'Existing Parent' } });

        expect(result.rejections).toEqual([
            {
                section: 'secondaryParent',
                code: 'lead_limit',
                message: expect.stringContaining(String(MAX_HOUSEHOLD_LEADS)),
            },
        ]);
    });

    it('refuses a sysadmin who does not lead the household, saving nothing', async () => {
        prisma.person.findUnique.mockResolvedValueOnce({ ...baseUser, isHouseholdLead: false, isSysadmin: true });

        await expect(saveIntake(1, { secondaryParent: { id: 4, name: 'Existing Parent' }, children: [{ id: 4, dob: '2015-01-01' }] }))
            .rejects.toMatchObject({ code: 'not_lead' });

        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(addHouseholdLead).not.toHaveBeenCalled();
    });

    it('a lead promotion in a DENIED household is a rejection raised to the board', async () => {
        addHouseholdLead.mockRejectedValue(new HouseholdLeadDeniedError(7, 4));

        const result = await saveIntake(1, { secondaryParent: { id: 4, name: 'Existing Parent' } });

        expect(result.rejections).toEqual([
            { section: 'secondaryParent', code: 'household_denied', message: expect.stringContaining('denied membership') },
        ]);
        expect(raiseDeniedHouseholdActivity).toHaveBeenCalledWith(expect.objectContaining({ householdId: 7, personId: 4 }));
    });

    it('a youth second parent is a rejection, kept as a household member', async () => {
        prisma.person.create.mockResolvedValue({ id: 55 });
        addHouseholdLead.mockRejectedValue(new HouseholdLeadYouthError(7, 55));

        const result = await saveIntake(1, { secondaryParent: { name: 'Young Person', dob: '2015-01-01' } });

        expect(prisma.person.create).toHaveBeenCalled();
        expect(result.rejections).toEqual([{ section: 'secondaryParent', code: 'youth', message: expect.stringContaining('under 18') }]);
    });

    it('an existing second parent with no age is a rejection, kept as a household member', async () => {
        addHouseholdLead.mockRejectedValue(new HouseholdLeadAgeUnknownError(7, 4));

        const result = await saveIntake(1, { secondaryParent: { id: 4, name: 'No Age Yet' } });

        expect(result.rejections).toEqual([{ section: 'secondaryParent', code: 'age_unknown', message: expect.stringContaining('date of birth') }]);
    });

    it.each([
        ['second parent', { secondaryParent: { name: 'No Age Yet' } }, 'secondaryParent'],
        ['second parent who is not over 25', { secondaryParent: { name: 'No Age Yet', dob: null, over25: false } }, 'secondaryParent'],
        ['child', { children: [{ name: 'New Kid' }] }, 'children'],
    ])('refuses a new %s with no date of birth or over 25, creating nobody', async (_who, input, field) => {
        await expect(saveIntake(1, input)).rejects.toMatchObject({
            code: 'age_required',
            message: 'Enter a date of birth, or tick "over 25" for an adult. Everyone needs an age on file.',
            fields: [field],
        });
        expect(prisma.person.create).not.toHaveBeenCalled();
    });

    it('raises a denied promotion only after the transaction commits', async () => {
        addHouseholdLead.mockRejectedValue(new HouseholdLeadDeniedError(7, 4));
        const committed = jest.fn();
        prisma.$transaction.mockImplementationOnce(async (cb: (t: unknown) => unknown) => {
            const out = await cb(tx);
            expect(raiseDeniedHouseholdActivity).not.toHaveBeenCalled();
            committed();
            return out;
        });

        await saveIntake(1, { secondaryParent: { id: 4, name: 'Existing Parent' } });

        expect(committed).toHaveBeenCalled();
        expect(raiseDeniedHouseholdActivity).toHaveBeenCalledTimes(1);
    });

    it('a rollback drops the denied raise', async () => {
        addHouseholdLead.mockRejectedValue(new HouseholdLeadDeniedError(7, 4));
        prisma.person.update.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('write failed'));

        await expect(saveIntake(1, { secondaryParent: { id: 4, name: 'Parent' }, children: [{ id: 4, name: 'Child' }] })).rejects.toThrow('write failed');

        expect(raiseDeniedHouseholdActivity).not.toHaveBeenCalled();
    });

    describe('a failure after the outcome is settled', () => {
        const dbDown = new Error('database unavailable');
        it('a failed denied raise still reports the committed save', async () => {
            addHouseholdLead.mockRejectedValue(new HouseholdLeadDeniedError(7, 4));
            raiseDeniedHouseholdActivity.mockRejectedValueOnce(dbDown);

            const result = await saveIntake(1, { secondaryParent: { id: 4, name: 'Parent' } });

            expect(result.rejections).toEqual([expect.objectContaining({ code: 'household_denied' })]);
            const ref = expect.objectContaining({ householdId: 7, personId: 4 });
            expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('denied household raise'), ref, dbDown);
            expect(logBackendError).toHaveBeenCalledWith(dbDown, 'saveIntake denied household raise', ref);
        });

        it('a failed state read returns a null state, not an error', async () => {
            prisma.person.findUnique.mockResolvedValueOnce(baseUser).mockRejectedValueOnce(dbDown);

            const result = await saveIntake(1, { primaryParent: { name: 'Pat' } });

            expect(result).toEqual({ state: null, rejections: [], warning: null });
            expect(prisma.person.update).toHaveBeenCalled();
            expect(logBackendError).toHaveBeenCalledWith(dbDown, 'saveIntake state read', { userId: 1 });
        });
    });

    it('child already a household member → update; a new named child → create', async () => {
        prisma.person.create.mockResolvedValue({ id: 56 });

        await saveIntake(1, {
            children: [
                { id: 4, name: 'Existing Kid' },
                { name: 'New Kid', dob: '2015-01-01' },
            ],
        });

        expect(prisma.person.update).toHaveBeenCalledWith({
            where: { id: 4 },
            data: { name: 'Existing Kid' },
        });
        expect(prisma.person.create).toHaveBeenCalledWith({
            data: { id: MINTED_ID, householdId: 7, name: 'New Kid', dateOfBirth: new Date('2015-01-01T00:00:00Z'), isDeclaredAdult: false, ageToCome: null, allergies: null },
        });
    });

    it('keeps the stored name of a saved child whose name is blanked, saving the rest', async () => {
        const result = await saveIntake(1, {
            household: { city: 'Austin' },
            children: [{ id: 4, name: '   ', allergies: 'bees' }],
        });

        expect(prisma.person.update).toHaveBeenCalledWith({ where: { id: 4 }, data: { allergies: 'bees' } });
        expect(prisma.household.update).toHaveBeenCalled();
        expect(result.rejections).toEqual([
            { section: 'children', code: 'name_required', message: expect.stringContaining('left as it was') },
        ]);
    });

    it('a saved child sent without a name key is updated with no rejection', async () => {
        const result = await saveIntake(1, { children: [{ id: 4, allergies: 'bees' }] });
        expect(prisma.person.update).toHaveBeenCalledWith({ where: { id: 4 }, data: { allergies: 'bees' } });
        expect(result.rejections).toEqual([]);
    });

    it('reports nameless new children once, creates none of them and saves the rest', async () => {
        prisma.person.create.mockResolvedValue({ id: 56 });
        const result = await saveIntake(1, {
            children: [{ name: '', dob: '2015-01-01' }, { name: '', allergies: 'bees' }, { name: 'New Kid', dob: '2015-01-01' }],
        });

        expect(prisma.person.create).toHaveBeenCalledTimes(1);
        expect(prisma.person.create).toHaveBeenCalledWith({ data: expect.objectContaining({ name: 'New Kid' }) });
        expect(result.rejections).toEqual([
            { section: 'children', code: 'name_required', message: expect.stringContaining('without a name') },
        ]);
    });

    // A padded name passes the trimmed gate but must store trimmed — the
    // create write goes through nameWrite like every other write path.
    it('stores a padded new-child name trimmed', async () => {
        prisma.person.create.mockResolvedValue({ id: 56 });
        await saveIntake(1, { children: [{ name: '  John  ', dob: '2015-01-01' }] });
        expect(prisma.person.create).toHaveBeenCalledWith({
            data: { id: MINTED_ID, householdId: 7, name: 'John', dateOfBirth: new Date('2015-01-01T00:00:00Z'), isDeclaredAdult: false, ageToCome: null, allergies: null },
        });
    });

    // "   " is truthy, so a bare `else if (child.name)` gate
    // would create a child with a whitespace-only stored name.
    it('does not create a child from a whitespace-only name', async () => {
        const result = await saveIntake(1, { children: [{ name: '   ' }] });
        expect(prisma.person.create).not.toHaveBeenCalled();
        expect(result.rejections).toEqual([]);
    });
});

describe('submitIntake', () => {
    const inFlightUser = {
        id: 1,
        householdId: 7,
        isSysadmin: false,
        isHouseholdLead: true,
        household: {
            id: 7,
            line1: '1 Main St',
            city: 'Austin',
            state: 'TX',
            postalCode: '78701',
            emergencyContacts: [{ conflictParticipantId: null, name: 'Aunt May', phone: '555-555-2000' }],
            householdMembers: [{ id: 1, name: 'Primary', dateOfBirth: null, isDeclaredAdult: true }],
            orgMembership: { processes: [{ id: 11, orgMembershipId: 42, kind: 'INITIAL', status: 'INTAKE' }] },
        },
    };

    // The status write, its audit row and the allowlist share one transaction; run it on the root mock.
    beforeEach(() => {
        prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(prisma));
        prisma.person.findUnique.mockResolvedValue(inFlightUser);
        prisma.boardSettings.findUnique.mockResolvedValue(null);
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
        prisma.orgMembershipProcess.findUniqueOrThrow.mockResolvedValue({ id: 11, status: 'PENDING_EXTERNAL_ACTION' });
        mockPerson.findMany.mockResolvedValue([{ dateOfBirth: null, isDeclaredAdult: true }]);
    });

    afterEach(() => mockPerson.findMany.mockResolvedValue([]));

    afterAll(() => {
        prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(tx));
    });

    it('refuses a household with no adult lead, and moves nothing on', async () => {
        prisma.person.findUnique.mockResolvedValue({ ...inFlightUser, dateOfBirth: new Date('2012-06-01'), isDeclaredAdult: false });
        mockPerson.findMany.mockResolvedValue([{ dateOfBirth: new Date('2012-06-01'), isDeclaredAdult: false }]);

        await expect(submitIntake(1)).rejects.toMatchObject({ code: 'no_adult_lead' });
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('asks a caller with no age on file for theirs', async () => {
        prisma.person.findUnique.mockResolvedValue({ ...inFlightUser, dateOfBirth: null, isDeclaredAdult: false });
        mockPerson.findMany.mockResolvedValue([{ dateOfBirth: null, isDeclaredAdult: false }]);

        await expect(submitIntake(1)).rejects.toMatchObject({
            code: 'own_age_unknown',
            message: 'Add your date of birth, or confirm you are over 25, before your household can apply.',
        });
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('writes the status and its audit row in one transaction', async () => {
        prisma.auditLog.create.mockRejectedValueOnce(new Error('audit write failed'));

        await expect(submitIntake(1)).rejects.toThrow('audit write failed');
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(advanceExternalIfComplete).not.toHaveBeenCalled();
    });

    it('no_process when there is no INTAKE-status INITIAL process', async () => {
        prisma.person.findUnique.mockResolvedValue({
            ...inFlightUser,
            household: { ...inFlightUser.household, orgMembership: { processes: [] } },
        });

        await expect(submitIntake(1)).rejects.toMatchObject({ code: 'no_process' });
    });

    it('CAS from INTAKE: a concurrent archive or double submit (count 0) → no_process, no audit, no advance (F-11)', async () => {
        prisma.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });

        await expect(submitIntake(1)).rejects.toMatchObject({ code: 'no_process' });
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
        expect(advanceExternalIfComplete).not.toHaveBeenCalled();
    });

    it('incomplete: missing address and missing valid emergency contact are both reported', async () => {
        prisma.person.findUnique.mockResolvedValue({
            ...inFlightUser,
            household: { ...inFlightUser.household, line1: null, emergencyContacts: [] },
        });

        await expect(submitIntake(1)).rejects.toMatchObject({
            code: 'incomplete',
            fields: expect.arrayContaining(['address', 'emergencyContact']),
        });
    });

    it('incomplete: a household member with no age on file blocks the submit', async () => {
        prisma.person.findUnique.mockResolvedValue({
            ...inFlightUser,
            household: {
                ...inFlightUser.household,
                householdMembers: [...inFlightUser.household.householdMembers, { id: 4, name: 'Kid', dateOfBirth: null, isDeclaredAdult: false }],
            },
        });

        await expect(submitIntake(1)).rejects.toMatchObject({ code: 'incomplete', fields: ['memberAges'] });
        expect(prisma.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('lands at PENDING_EXTERNAL_ACTION without stamping, then settles the household before the external advance', async () => {
        await submitIntake(1);

        expect(prisma.orgMembershipProcess.updateMany).toHaveBeenCalledWith({
            where: { id: 11, status: 'INTAKE' },
            data: expect.not.objectContaining({ bgClearedAt: expect.anything() }),
        });
        // Settle stamps a qualifying household, and blocks one whose adult is disputed.
        expect(settleAfterEvent).toHaveBeenCalledWith(7, expect.any(String), {}, expect.anything());
        expect(settleAfterEvent.mock.invocationCallOrder[0]).toBeLessThan(advanceExternalIfComplete.mock.invocationCallOrder[0]);
        expect(applyVolunteerFamilyStatus).not.toHaveBeenCalled();
    });


    it('re-runs the external advance after landing at PENDING_EXTERNAL_ACTION and returns its result', async () => {
        // Board pre-marked contract + BG consent on the INTAKE row, so the gate is
        // already met when we arrive — the advance carries the process to PENDING_PAYMENT.
        advanceExternalIfComplete.mockResolvedValue({ id: 11, status: 'PENDING_PAYMENT' });

        const result = await submitIntake(1);

        expect(advanceExternalIfComplete).toHaveBeenCalledWith(11);
        expect(result).toEqual({ id: 11, status: 'PENDING_PAYMENT' });
    });

    it('falls back to the re-read process when the external advance is a no-op', async () => {
        // Nothing pre-marked ⇒ advanceExternalIfComplete finds the gate unmet and
        // returns the still-PENDING_EXTERNAL_ACTION process (here left undefined to
        // exercise the fallback); submitIntake reports the phase it advanced to.
        advanceExternalIfComplete.mockResolvedValue(undefined);

        const result = await submitIntake(1);

        expect(advanceExternalIfComplete).toHaveBeenCalledWith(11);
        expect(result).toEqual({ id: 11, status: 'PENDING_EXTERNAL_ACTION' });
    });

});
