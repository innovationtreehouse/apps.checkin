/**
 * @jest-environment node
 *
 * Enrollment rules: who may enroll or take a place away, the limits and the
 * Board's override, free against paid, and the paid-place exit refusals.
 */
import { enrollParticipant, exitParticipant, ALREADY_ENROLLED, PRICE_JUST_CHANGED, PROGRAM_FULL, RESERVED_PLACE, STOCK_WARNING, type EnrollmentActor, type EnrollRequest } from '@/lib/programs/participantEnrollment';
import { NEVER_PAID_FREE_PLACE } from '@/lib/programs/memberPrice';
import { enrollPlace, reenrollPlace } from '@/lib/programs/enrollmentCommands';
import { deleteAndReleaseHold, ENROLLMENT_CLOSED, lockProgramForClaim, PROGRAM_ENDED_NO_CLAIMS, ProgramCapacityError, SALE_ENDED, withdrawParticipant } from '@/lib/program/capacity';
import { hasHouseholdConflict } from '@/lib/conflictOfInterest';
import { householdHasAdultLead, householdLeadship, setsHouseholdAges } from '@/lib/household/leads';
import { NO_ADULT_LEAD_REFUSAL } from '@/lib/household/adultLead';
import { householdMayEnrol } from '@/lib/emergencyContacts/service';
import { isMembershipFeeSettled, isMembershipFeeSettledThrough } from '@/lib/orgMembership';
import { changeProgramStockWith } from '@/lib/shopify/stock';
import { enrollByHandIn, readMatchedOrder, refuseUnusableOrder, type MatchedOrder } from '@/lib/programs/enrollByHand';
import { sendHandEnrollmentConfirmation, sendNotification } from '@/lib/notifications';
import { PROGRAM_ENDED_PAYMENT } from '@/lib/programs/checkoutSignature';
import { openPersonAgreementOnEngage } from '@/lib/membership/personAgreementTriggers';
import { logBackendError, logger } from '@/lib/logger';
import { POST } from '@/app/api/programs/[id]/participants/route';

// `program` is the row read under the lock; unset, it is the one read before the lock.
const mockLocked: { program: Record<string, unknown> | null; enrolled: number } = { program: null, enrolled: 0 };
const mockTx = {
    auditLog: { create: jest.fn() },
    program: { findUniqueOrThrow: jest.fn() },
    programParticipant: { count: jest.fn(async () => mockLocked.enrolled) },
};
const mockDb = {
    program: { findUnique: jest.fn() },
    person: { findUnique: jest.fn(), findFirst: jest.fn() },
    programParticipant: { findUnique: jest.fn() },
};
const mockState = { stockLanded: true, exit: { enrollment: { status: 'ACTIVE' }, released: false, shopifyOk: true } };

jest.mock('@/lib/prisma', () => ({ __esModule: true, get default() { return mockDb; } }));
jest.mock('@/lib/logger', () => ({ ...jest.requireActual('@/lib/logger'), logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() }, logBackendError: jest.fn(async () => undefined) }));
jest.mock('@/lib/auth', () => ({
    withAuth: (_options: unknown, handler: (req: unknown, auth: unknown, ctx: unknown) => unknown) =>
        (req: unknown, ctx: unknown) => handler(req, { type: 'session', user: { id: 40, isSysadmin: false, isBoardMember: true, isFinance: false } }, ctx),
}));
const mockToday = new Date('2026-12-08T00:00:00Z');
const mockCoverage = new Date('2027-09-01T00:00:00Z');
jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn(async () => mockToday) }));
jest.mock('@/lib/household/archiveGuard', () => ({ lockLiveHouseholdsOf: jest.fn(async () => undefined) }));
jest.mock('@/lib/household/leads', () => ({
    householdHasAdultLead: jest.fn(async () => true),
    householdLeadship: jest.fn(async () => null),
    setsHouseholdAges: jest.fn(async () => true),
    householdLeadsWhere: (householdId: number) => ({ householdId, isHouseholdLead: true }),
}));
jest.mock('@/lib/conflictOfInterest', () => ({
    ...jest.requireActual('@/lib/conflictOfInterest'),
    hasHouseholdConflict: jest.fn(async () => false),
}));
jest.mock('@/lib/emergencyContacts/service', () => ({ householdMayEnrol: jest.fn(async () => true), NO_EMERGENCY_CONTACT_TO_ENROL: 'no contact' }));
jest.mock('@/lib/orgMembership', () => ({
    isMembershipFeeSettled: jest.fn(async () => true),
    isMembershipFeeSettledThrough: jest.fn(async () => true),
    programCoverageDate: jest.fn(async () => mockCoverage),
}));
jest.mock('@/lib/programs/storeClosed', () => ({ isProgramStoreClosed: jest.fn(async () => false) }));
jest.mock('@/lib/notifications', () => ({ sendNotification: jest.fn(async () => true), sendHandEnrollmentConfirmation: jest.fn(async () => undefined) }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({ openPersonAgreementOnEngage: jest.fn(async () => undefined) }));
jest.mock('@/lib/shopify/stock', () => ({
    changeProgramStockWith: jest.fn(async (_program: unknown, _reason: string, change: (tx: unknown) => Promise<{ result: unknown }>) =>
        ({ result: (await change(mockTx)).result, landed: mockState.stockLanded })),
}));
jest.mock('@/lib/program/capacity', () => ({
    ...jest.requireActual('@/lib/program/capacity'),
    lockProgramForClaim: jest.fn(async () => undefined),
    withdrawParticipant: jest.fn(async () => mockState.exit),
    deleteAndReleaseHold: jest.fn(async () => mockState.exit),
}));
jest.mock('@/lib/programs/enrollmentCommands', () => ({
    enrollPlace: jest.fn(async () => ({ status: 'PENDING' })),
    reenrollPlace: jest.fn(async () => ({ status: 'PENDING' })),
}));
jest.mock('@/lib/programs/enrollByHand', () => ({
    enrollByHandIn: jest.fn(async () => ({ row: { status: 'ACTIVE' }, delta: -1 })),
    readMatchedOrder: jest.fn(async () => null),
    refuseUnusableOrder: jest.fn(async () => undefined),
}));

const PROGRAM_ID = 7;
const KID = 20;
const LEAD = 30;
const BOARD = 40;

const program = (over: Record<string, unknown> = {}) => ({
    id: PROGRAM_ID, name: 'Robotics', phase: 'UPCOMING', enrollmentStatus: 'OPEN', orgMemberOnly: false,
    minAge: null, maxAge: null, startAt: new Date('2027-03-01T00:00:00Z'), offSaleAt: null, saleEndedAt: null,
    orgMemberPriceCents: 5000, nonOrgMemberPriceCents: 6000, shopifyVariantId: 'var-1', claimantShopifyVariantId: null,
    maxParticipants: 10, leadMentorId: null,
    ...over,
});
const child = { dateOfBirth: new Date('2015-01-01T00:00:00Z'), isDeclaredAdult: false, householdId: 4 };
const adult = { dateOfBirth: new Date('1980-01-01T00:00:00Z'), isDeclaredAdult: false };

const parent: EnrollmentActor = { id: LEAD, isSysadmin: false, isBoardMember: false, isFinance: false };
const board: EnrollmentActor = { id: BOARD, isSysadmin: false, isBoardMember: true, isFinance: false };
const finance: EnrollmentActor = { id: BOARD, isSysadmin: false, isBoardMember: false, isFinance: true };
const stranger: EnrollmentActor = { id: 99, isSysadmin: false, isBoardMember: false, isFinance: false };

const plain: EnrollRequest = { basis: null, orderId: '', note: '', override: false };
const enroll = (actor: EnrollmentActor, request: Partial<EnrollRequest> = {}, personId = KID) =>
    enrollParticipant(PROGRAM_ID, personId, { ...plain, ...request }, actor);

beforeEach(() => {
    jest.clearAllMocks();
    mockLocked.program = null;
    mockLocked.enrolled = 0;
    mockState.stockLanded = true;
    mockState.exit = { enrollment: { status: 'ACTIVE' }, released: false, shopifyOk: true };
    mockDb.program.findUnique.mockResolvedValue(program());
    mockTx.program.findUniqueOrThrow.mockImplementation(async () => mockLocked.program ?? mockDb.program.findUnique());
    mockDb.person.findUnique.mockResolvedValue(child);
    mockDb.person.findFirst.mockImplementation(async ({ where }: { where: { id: number } }) => (where.id === LEAD ? adult : null));
    mockDb.programParticipant.findUnique.mockResolvedValue(null);
});

describe('enrollParticipant: a price changed while the claim waited', () => {
    it.each([
        ['the member price', { orgMemberPriceCents: 4000 }],
        ['the full price', { nonOrgMemberPriceCents: 9000 }],
        ['members-only', { orgMemberOnly: true }],
        ['a paid program made free', { orgMemberPriceCents: null, nonOrgMemberPriceCents: null }],
    ])('refuses when the locked row differs in %s, and claims nothing', async (_label, over) => {
        mockTx.program.findUniqueOrThrow.mockResolvedValue(program(over));
        await expect(enroll(parent)).rejects.toMatchObject({ message: PRICE_JUST_CHANGED, status: 400 });
        expect(enrollPlace).not.toHaveBeenCalled();
    });

    it('refuses the Board too, before asking about any limit', async () => {
        mockTx.program.findUniqueOrThrow.mockResolvedValue(program({ enrollmentStatus: 'CLOSED', nonOrgMemberPriceCents: 9000 }));
        await expect(enroll(board)).rejects.toMatchObject({ message: PRICE_JUST_CHANGED, status: 400 });
        expect(enrollPlace).not.toHaveBeenCalled();
    });
});

describe('enrollParticipant: who may enroll', () => {
    it('refuses a missing program', async () => {
        mockDb.program.findUnique.mockResolvedValue(null);
        expect(await enroll(parent)).toEqual({ refused: { status: 404, error: 'Program not found' } });
    });

    it('refuses someone who is neither the person, their lead, nor staff', async () => {
        expect(await enroll(stranger)).toEqual({ refused: { status: 403, error: expect.stringMatching(/^Forbidden: Not authorized to enroll/) } });
    });

    it('refuses a household lead enrolling a person who is not on file', async () => {
        mockDb.person.findUnique.mockResolvedValue(null);
        expect(await enroll(parent)).toEqual({ refused: { status: 403, error: expect.stringMatching(/^Forbidden: Not authorized to enroll/) } });
        expect(enrollPlace).not.toHaveBeenCalled();
    });

    it('refuses everyone in a household with no known-adult lead', async () => {
        jest.mocked(householdHasAdultLead).mockResolvedValueOnce(false);
        expect(await enroll(parent)).toEqual({ refused: { status: 403, error: NO_ADULT_LEAD_REFUSAL } });
    });

    it('refuses a lead under 18', async () => {
        mockDb.person.findFirst.mockResolvedValue({ dateOfBirth: new Date('2012-01-01T00:00:00Z'), isDeclaredAdult: false });
        jest.mocked(householdHasAdultLead).mockResolvedValueOnce(true);
        expect(await enroll(parent)).toEqual({ refused: { status: 403, error: "A household lead under 18 can't enroll a participant." } });
    });

    it('lets Finance enroll by hand, but no lead', async () => {
        expect(await enroll(parent, { basis: 'COMP' })).toEqual({ refused: { status: 403, error: 'Only the Board or Finance enroll someone without a store payment.' } });
        expect(await enroll(finance, { basis: 'COMP' })).toEqual({ enrollment: { status: 'ACTIVE' } });
    });

    it('refuses a hand enrollment in the actor\'s own household', async () => {
        jest.mocked(hasHouseholdConflict).mockResolvedValueOnce(true);
        expect(await enroll(board, { basis: 'OUTSIDE_PAYMENT' })).toEqual({ refused: { status: 403, error: expect.stringMatching(/your own household/) } });
    });

    it('refuses a self-enrolling minor', async () => {
        mockDb.person.findUnique.mockResolvedValue({ ...child, dateOfBirth: new Date('2010-01-01T00:00:00Z') });
        jest.mocked(householdHasAdultLead).mockResolvedValueOnce(true);
        expect(await enroll({ ...parent, id: KID })).toEqual({ refused: { status: 403, error: 'A household lead must enroll a participant under 18.' } });
    });

    it('asks a self-enrolling person of unknown age for a date of birth, and enrolls them once they are a known adult', async () => {
        const self = { ...parent, id: KID };
        mockDb.person.findUnique.mockResolvedValue({ ...child, dateOfBirth: null });
        expect(await enroll(self)).toEqual({ refused: { status: 403, error: 'Add your date of birth (or confirm you are over 25) before enrolling yourself.' } });
        expect(enrollPlace).not.toHaveBeenCalled();

        mockDb.person.findUnique.mockResolvedValue({ ...child, dateOfBirth: null, isDeclaredAdult: true });
        expect(await enroll(self)).toEqual({ enrollment: { status: 'PENDING' } });

        mockDb.person.findUnique.mockResolvedValue({ ...child, dateOfBirth: adult.dateOfBirth });
        expect(await enroll(self)).toEqual({ enrollment: { status: 'PENDING' } });
    });

    it('sends a self-enrolling person of unknown age to a household lead when they may not set their own age', async () => {
        mockDb.person.findUnique.mockResolvedValue({ ...child, dateOfBirth: null });
        jest.mocked(setsHouseholdAges).mockResolvedValueOnce(false);
        expect(await enroll({ ...parent, id: KID })).toEqual({ refused: { status: 403, error: 'A household lead must add your date of birth before you can enroll yourself.' } });
        expect(setsHouseholdAges).toHaveBeenCalledWith(mockDb, KID, child.householdId);
        expect(enrollPlace).not.toHaveBeenCalled();
    });

    it('asks a family without an emergency contact for one, but not roster staff', async () => {
        jest.mocked(householdMayEnrol).mockResolvedValue(false);
        expect(await enroll(parent)).toEqual({ refused: { status: 400, error: 'no contact' } });
        expect(await enroll(board)).toEqual({ enrollment: { status: 'PENDING' } });
        jest.mocked(householdMayEnrol).mockResolvedValue(true);
    });
});

describe('enrollParticipant: a person who is not on file', () => {
    const sysadmin: EnrollmentActor = { ...board, isBoardMember: false, isSysadmin: true };
    const NOT_FOUND = { refused: { status: 404, error: 'Person not found' } };
    const FORBIDDEN = { refused: { status: 403, error: expect.stringMatching(/^Forbidden: Not authorized to enroll/) } };

    beforeEach(() => { mockDb.person.findUnique.mockResolvedValue(null); });

    const expectNothingWritten = () => {
        expect(changeProgramStockWith).not.toHaveBeenCalled();
        expect(enrollPlace).not.toHaveBeenCalled();
        expect(reenrollPlace).not.toHaveBeenCalled();
        expect(enrollByHandIn).not.toHaveBeenCalled();
        expect(mockTx.auditLog.create).not.toHaveBeenCalled();
        expect(sendNotification).not.toHaveBeenCalled();
        expect(sendHandEnrollmentConfirmation).not.toHaveBeenCalled();
        expect(openPersonAgreementOnEngage).not.toHaveBeenCalled();
    };

    it.each<[string, EnrollmentActor, Partial<EnrollRequest>, Record<string, unknown>]>([
        ['the Board', board, {}, {}],
        ['the Board without a store payment', board, { basis: 'COMP' }, {}],
        ['the Board overriding an age limit', board, { override: true }, { minAge: 16 }],
        ['a sysadmin', sysadmin, {}, {}],
        ['Finance without a store payment', finance, { basis: 'COMP' }, {}],
    ])('answers not found to %s, and writes nothing', async (_label, actor, request, over) => {
        mockDb.program.findUnique.mockResolvedValue(program(over));
        expect(await enroll(actor, request)).toEqual(NOT_FOUND);
        expectNothingWritten();
    });

    it('answers not found to someone enrolling themselves, and writes nothing', async () => {
        expect(await enroll({ ...parent, id: KID })).toEqual(NOT_FOUND);
        expectNothingWritten();
    });

    it.each<[string, EnrollmentActor, Partial<EnrollRequest>]>([
        ['someone with no standing', stranger, {}],
        ['someone with no standing asking to skip the store payment', stranger, { basis: 'COMP' }],
        ['Finance enrolling through the store', finance, {}],
    ])('refuses %s as it does for a person on file', async (_label, actor, request) => {
        const missing = await enroll(actor, request);
        expect(missing).toEqual(FORBIDDEN);
        mockDb.person.findUnique.mockResolvedValue(child);
        expect(await enroll(actor, request)).toEqual(missing);
        expectNothingWritten();
    });

    it('sends the 404 from the route and logs no error', async () => {
        const res = await POST(
            new Request(`http://x/api/programs/${PROGRAM_ID}/participants`, { method: 'POST', body: JSON.stringify({ personId: KID }) }) as never,
            { params: Promise.resolve({ id: String(PROGRAM_ID) }) },
        );
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Person not found' });
        expect(logger.error).not.toHaveBeenCalled();
        expect(logBackendError).not.toHaveBeenCalled();
        expectNothingWritten();
    });
});

describe('enrollParticipant: an existing place', () => {
    it('sends an unpaid claim back to its checkout, and refuses it once the program ends', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'PENDING' });
        expect(await enroll(parent)).toEqual({ refused: { status: 409, error: ALREADY_ENROLLED } });
        mockDb.program.findUnique.mockResolvedValue(program({ phase: 'FINISHED' }));
        expect(await enroll(parent)).toEqual({ refused: { status: 400, error: PROGRAM_ENDED_PAYMENT } });
    });

    it('settles an unpaid claim by hand without a new row, warning when the stock push failed', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'PENDING' });
        mockState.stockLanded = false;
        expect(await enroll(board, { basis: 'OUTSIDE_PAYMENT' })).toEqual({ enrollment: { status: 'ACTIVE' }, warning: STOCK_WARNING });
        expect(enrollPlace).not.toHaveBeenCalled();
        expect(sendNotification).not.toHaveBeenCalled();
    });

    it('confirms a claim enrolled by hand to the person, once', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'PENDING' });
        await enroll(board, { basis: 'COMP' });
        expect(sendHandEnrollmentConfirmation).toHaveBeenCalledTimes(1);
        expect(sendHandEnrollmentConfirmation).toHaveBeenCalledWith(KID, 'Robotics', 'COMP');
    });

    it('confirms nothing when the hand enrollment is refused or the place moved on', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'PENDING' });
        jest.mocked(enrollByHandIn).mockRejectedValueOnce(new Error('This place is no longer unpaid.'));
        await expect(enroll(board, { basis: 'OUTSIDE_PAYMENT' })).rejects.toThrow('no longer unpaid');
        jest.mocked(hasHouseholdConflict).mockResolvedValueOnce(true);
        expect(await enroll(board, { basis: 'OUTSIDE_PAYMENT' })).toEqual({ refused: { status: 403, error: expect.stringMatching(/your own household/) } });
        expect(sendHandEnrollmentConfirmation).not.toHaveBeenCalled();
    });

    it('refuses a reserved place', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'RESERVED' });
        expect(await enroll(parent)).toEqual({ refused: { status: 409, error: RESERVED_PLACE } });
    });

    it('reactivates a withdrawn place instead of creating one', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'WITHDRAWN' });
        expect(await enroll(parent)).toEqual({ enrollment: { status: 'PENDING' } });
        expect(reenrollPlace).toHaveBeenCalledWith(mockTx, { programId: PROGRAM_ID, personId: KID }, false, LEAD, {});
        expect(enrollPlace).not.toHaveBeenCalled();
    });

    it('answers already enrolled when the withdrawn place moved on meanwhile', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'WITHDRAWN' });
        jest.mocked(reenrollPlace).mockResolvedValueOnce(null);
        expect(await enroll(parent)).toEqual({ refused: { status: 409, error: ALREADY_ENROLLED } });
        expect(sendNotification).not.toHaveBeenCalled();
    });
});

describe('enrollParticipant: limits and the override', () => {
    it('refuses an ended program before any limit', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ phase: 'FINISHED' }));
        expect(await enroll(board, { override: true })).toEqual({ refused: { status: 409, error: PROGRAM_ENDED_NO_CLAIMS } });
    });

    it('refuses an adult with no date of birth on a program with a maximum age, and the Board overrides it', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ maxAge: 18 }));
        mockDb.person.findUnique.mockResolvedValue({ ...child, dateOfBirth: null, isDeclaredAdult: true });
        expect(await enroll(parent)).toEqual({ refused: { status: 400, error: "Participant is outside this program's age range.", requiresOverride: true } });
        expect(enrollPlace).not.toHaveBeenCalled();
        expect(await enroll(board, { override: true })).toEqual({ enrollment: { status: 'PENDING' } });
    });

    it.each([
        ['closed enrollment', { enrollmentStatus: 'CLOSED' }, ENROLLMENT_CLOSED],
        ['an ended sale', { saleEndedAt: new Date('2026-12-01T00:00:00Z') }, SALE_ENDED],
        ['too young', { minAge: 16 }, 'Participant must be at least 16 years old.'],
        ['too old', { maxAge: 8 }, 'Participant maximum age is 8 years old.'],
    ])('refuses %s as overridable, and the Board overrides it', async (_label, over, error) => {
        mockDb.program.findUnique.mockResolvedValue(program(over));
        expect(await enroll(parent, { override: true })).toEqual({ refused: { status: 400, error, requiresOverride: true } });
        expect(await enroll(board, { override: true })).toEqual({ enrollment: { status: 'PENDING' } });
        expect(lockProgramForClaim).toHaveBeenLastCalledWith(mockTx, PROGRAM_ID, 1, false, undefined);
    });

    it.each([
        ['a child in a program for 8 to 12', 'CHILD', { minAge: 8, maxAge: 12 }],
        ['an adult in a program for 21 and up', 'ADULT', { minAge: 21 }],
    ])('refuses %s until a lead gives the exact age', async (_label, ageToCome, over) => {
        mockDb.program.findUnique.mockResolvedValue(program(over));
        mockDb.person.findUnique.mockResolvedValue({ ...child, dateOfBirth: null, ageToCome });
        expect(await enroll(parent)).toEqual({ refused: { status: 400, error: expect.stringMatching(/A lead of their household must add it/), requiresOverride: true } });
    });

    it.each([
        ['a child in a program up to 17', 'CHILD', { maxAge: 17 }],
        ['an adult in a program for 18 and up', 'ADULT', { minAge: 18 }],
        ['a child in a program with no limits', 'CHILD', {}],
    ])('enrolls %s with the exact age still to come', async (_label, ageToCome, over) => {
        mockDb.program.findUnique.mockResolvedValue(program(over));
        mockDb.person.findUnique.mockResolvedValue({ ...child, dateOfBirth: null, ageToCome });
        expect(await enroll(parent)).toEqual({ enrollment: { status: 'PENDING' } });
    });

    it('refuses a non-member on a members-only program', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ orgMemberOnly: true }));
        jest.mocked(isMembershipFeeSettled).mockResolvedValueOnce(false);
        expect(await enroll(parent)).toEqual({ refused: { status: 400, error: 'This program is for Treehouse Members only.', requiresOverride: true } });
    });

    it('does not let a conflicted Board member override for their own household', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ enrollmentStatus: 'CLOSED' }));
        jest.mocked(hasHouseholdConflict).mockResolvedValueOnce(true);
        expect(await enroll(board, { override: true })).toEqual({ refused: { status: 400, error: ENROLLMENT_CLOSED, requiresOverride: true } });
    });

    it('refuses a finance holder overriding a closed program, though Finance may waive the fee', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ enrollmentStatus: 'CLOSED' }));
        expect(await enroll(finance, { basis: 'COMP', override: true })).toEqual({ refused: { status: 400, error: ENROLLMENT_CLOSED, requiresOverride: true } });
        expect(enrollByHandIn).not.toHaveBeenCalled();
    });

    it('refuses a finance holder overriding a full program, though Finance may waive the fee', async () => {
        jest.mocked(lockProgramForClaim).mockImplementationOnce(async (_tx, _programId, _seats, enforceLimits) => {
            if (enforceLimits) throw new ProgramCapacityError(0);
        });
        await expect(enroll(finance, { basis: 'COMP', override: true })).rejects.toBeInstanceOf(ProgramCapacityError);
        expect(enrollByHandIn).not.toHaveBeenCalled();
    });

    it('enforces capacity under the lock for everyone who may not override', async () => {
        await enroll(parent, { override: true });
        expect(lockProgramForClaim).toHaveBeenLastCalledWith(mockTx, PROGRAM_ID, 1, true, mockToday);
        await enroll(finance, { override: true, basis: 'COMP' });
        expect(lockProgramForClaim).toHaveBeenLastCalledWith(mockTx, PROGRAM_ID, 1, true, mockToday);
    });
});

describe('enrollParticipant: the limits the Board is asked about', () => {
    const asked = (...limits: [code: string, message: string][]) => ({
        refused: { status: 400, error: limits[0][1], requiresOverride: true, limits: limits.map(([code, message]) => ({ code, message })) },
    });
    const FULL: [string, string] = ['FULL', PROGRAM_FULL];
    const CLOSED: [string, string] = ['ENROLLMENT_CLOSED', ENROLLMENT_CLOSED];
    const acknowledge = (...acknowledgedLimits: string[]) => ({ override: true, acknowledgedLimits });
    const sysadmin: EnrollmentActor = { ...board, isBoardMember: false, isSysadmin: true };

    afterEach(() => { jest.mocked(isMembershipFeeSettled).mockResolvedValue(true); });

    it.each<[string, Record<string, unknown>, [string, string]]>([
        ['closed enrollment', { enrollmentStatus: 'CLOSED' }, CLOSED],
        ['an ended sale', { saleEndedAt: new Date('2026-12-01T00:00:00Z') }, ['SALE_ENDED', SALE_ENDED]],
        ['members only', { orgMemberOnly: true }, ['MEMBERS_ONLY', 'This program is for Treehouse Members only.']],
        ['too young', { minAge: 16 }, ['TOO_YOUNG', 'Participant must be at least 16 years old.']],
        ['too old', { maxAge: 8 }, ['TOO_OLD', 'Participant maximum age is 8 years old.']],
        ['a full program', { maxParticipants: 0 }, FULL],
    ])('names %s alone, enrolls nobody, and enrolls once it is acknowledged', async (_label, over, limit) => {
        jest.mocked(isMembershipFeeSettled).mockResolvedValue(false);
        mockDb.program.findUnique.mockResolvedValue(program(over));
        for (const actor of [board, sysadmin]) {
            jest.mocked(enrollPlace).mockClear();
            jest.mocked(sendNotification).mockClear();
            expect(await enroll(actor)).toEqual(asked(limit));
            expect(enrollPlace).not.toHaveBeenCalled();
            expect(sendNotification).not.toHaveBeenCalled();
            expect(await enroll(actor, acknowledge(limit[0]))).toEqual({ enrollment: { status: 'PENDING' } });
        }
    });

    it.each<[string, Record<string, unknown>, [string, string]]>([
        ['no age on file', { dateOfBirth: null }, ['AGE_MISSING', 'Participant Date of Birth is missing.']],
        ['an exact age still to come', { dateOfBirth: null, ageToCome: 'CHILD' }, ['EXACT_AGE_NEEDED', "This program has an age limit, and this person's exact age isn't on file yet."]],
        ['an over-25 declaration', { dateOfBirth: null, isDeclaredAdult: true }, ['OUTSIDE_AGE_RANGE', "Participant is outside this program's age range."]],
    ])('names the age limit for %s', async (_label, age, limit) => {
        mockDb.program.findUnique.mockResolvedValue(program({ minAge: 8, maxAge: 12 }));
        mockDb.person.findUnique.mockResolvedValue({ ...child, ...age });
        expect(await enroll(board)).toEqual(asked(limit));
    });

    it('asks nothing when no limit applies', async () => {
        expect(await enroll(board)).toEqual({ enrollment: { status: 'PENDING' } });
    });

    it('names every limit that applies, capacity included, on a free or a priced program', async () => {
        const over = { enrollmentStatus: 'CLOSED', minAge: 16, maxParticipants: 2 };
        mockLocked.enrolled = 2;
        const all = asked(CLOSED, ['TOO_YOUNG', 'Participant must be at least 16 years old.'], FULL);
        mockDb.program.findUnique.mockResolvedValue(program(over));
        expect(await enroll(board, { basis: 'COMP' })).toEqual(all);
        expect(enrollByHandIn).not.toHaveBeenCalled();
        expect(await enroll(board, { basis: 'COMP', ...acknowledge('ENROLLMENT_CLOSED', 'TOO_YOUNG', 'FULL') })).toEqual({ enrollment: { status: 'ACTIVE' } });

        mockDb.program.findUnique.mockResolvedValue(program({ ...over, orgMemberPriceCents: 0, nonOrgMemberPriceCents: 0 }));
        expect(await enroll(board)).toEqual(all);
    });

    it('asks again, naming all of them, when a limit appears after the Board was asked', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ enrollmentStatus: 'CLOSED', maxParticipants: 2 }));
        mockLocked.enrolled = 1;
        expect(await enroll(board)).toEqual(asked(CLOSED));
        mockLocked.enrolled = 2;
        expect(await enroll(board, acknowledge('ENROLLMENT_CLOSED'))).toEqual(asked(CLOSED, FULL));
        expect(enrollPlace).not.toHaveBeenCalled();
    });

    it('judges the program as it stands under the lock', async () => {
        mockLocked.program = program({ enrollmentStatus: 'CLOSED' });
        expect(await enroll(board)).toEqual(asked(CLOSED));
        expect(jest.mocked(lockProgramForClaim).mock.invocationCallOrder[0]).toBeLessThan(mockTx.program.findUniqueOrThrow.mock.invocationCallOrder[0]);
    });

    it('waives nothing for acknowledged limits sent without the override', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ enrollmentStatus: 'CLOSED' }));
        expect(await enroll(board, { acknowledgedLimits: ['ENROLLMENT_CLOSED'] })).toEqual(asked(CLOSED));
    });

    it('offers no limits to acknowledge to Finance, or to the Board for their own household', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ enrollmentStatus: 'CLOSED' }));
        const plainRefusal = { refused: { status: 400, error: ENROLLMENT_CLOSED, requiresOverride: true } };
        expect(await enroll(finance, { basis: 'COMP', ...acknowledge('ENROLLMENT_CLOSED') })).toEqual(plainRefusal);
        jest.mocked(hasHouseholdConflict).mockResolvedValueOnce(true);
        expect(await enroll(board, acknowledge('ENROLLMENT_CLOSED'))).toEqual(plainRefusal);
        expect(enrollPlace).not.toHaveBeenCalled();
    });

    describe('a refusal nobody can override comes before the question', () => {
        const closed = { enrollmentStatus: 'CLOSED' };

        it('already enrolled', async () => {
            mockDb.program.findUnique.mockResolvedValue(program(closed));
            mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'ACTIVE' });
            expect(await enroll(board)).toEqual({ refused: { status: 409, error: ALREADY_ENROLLED } });
        });

        it('no way to pay', async () => {
            mockDb.program.findUnique.mockResolvedValue(program({ ...closed, shopifyVariantId: null }));
            expect(await enroll(board)).toEqual({ refused: { status: 400, error: expect.stringMatching(/no payment link/) } });
        });

        it('a payment on a free program', async () => {
            mockDb.program.findUnique.mockResolvedValue(program({ ...closed, orgMemberPriceCents: 0, nonOrgMemberPriceCents: 0 }));
            expect(await enroll(board, { basis: 'COMP' })).toEqual({ refused: { status: 400, error: expect.stringMatching(/^A free program takes no payment/) } });
        });

        it('a store order that cannot pay for the place', async () => {
            const order: MatchedOrder = { shopifyOrderId: '12', lines: [], cartProgramId: null, cartPersonIds: null };
            mockDb.program.findUnique.mockResolvedValue(program(closed));
            jest.mocked(readMatchedOrder).mockResolvedValueOnce(order).mockResolvedValueOnce(order);
            jest.mocked(refuseUnusableOrder).mockRejectedValueOnce(new Error('No seat left.'));
            await expect(enroll(board, { basis: 'MATCHED_ORDER', orderId: '12' })).rejects.toThrow('No seat left.');
            expect(await enroll(board, { basis: 'MATCHED_ORDER', orderId: '12' })).toEqual(asked(CLOSED));
        });
    });
});

describe('enrollParticipant: free against paid', () => {
    it('creates a free place ACTIVE and a priced one PENDING, and notifies', async () => {
        await enroll(parent);
        expect(enrollPlace).toHaveBeenLastCalledWith(mockTx, { programId: PROGRAM_ID, personId: KID }, false, LEAD, {});
        mockDb.program.findUnique.mockResolvedValue(program({ orgMemberPriceCents: 0, nonOrgMemberPriceCents: null }));
        await enroll(parent);
        expect(enrollPlace).toHaveBeenLastCalledWith(mockTx, { programId: PROGRAM_ID, personId: KID }, true, LEAD, {});
        expect(sendNotification).toHaveBeenCalledWith(KID, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' });
    });

    it('refuses a hand enrollment on a free program', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ orgMemberPriceCents: 0, nonOrgMemberPriceCents: 0 }));
        expect(await enroll(board, { basis: 'COMP' })).toEqual({ refused: { status: 400, error: expect.stringMatching(/^A free program takes no payment/) } });
    });

    it('refuses a priced program with no way to pay, unless enrolled by hand', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ shopifyVariantId: null }));
        expect(await enroll(parent)).toEqual({ refused: { status: 400, error: expect.stringMatching(/^This program has a price but no payment link/) } });
        expect(await enroll(board, { basis: 'COMP' })).toEqual({ enrollment: { status: 'ACTIVE' } });
        expect(enrollByHandIn).toHaveBeenCalled();
    });

    it('warns only a hand enrollment that its stock push failed', async () => {
        mockState.stockLanded = false;
        expect(await enroll(parent)).toEqual({ enrollment: { status: 'PENDING' } });
        expect(await enroll(board, { basis: 'COMP' })).toEqual({ enrollment: { status: 'ACTIVE' }, warning: STOCK_WARNING });
    });

    it('writes the claim inside the stock change, after the locks', async () => {
        await enroll(parent);
        expect(changeProgramStockWith).toHaveBeenCalledWith(expect.objectContaining({ id: PROGRAM_ID }), 'enroll', expect.any(Function), { inRequest: true });
        expect(jest.mocked(lockProgramForClaim).mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(enrollPlace).mock.invocationCallOrder[0]);
    });
});

describe('enrollParticipant: a $0 member price beside a full price', () => {
    const KEY = { programId: PROGRAM_ID, personId: KID };
    const freeToMembers = (over: Record<string, unknown> = {}) => program({ orgMemberPriceCents: 0, ...over });
    /** The stock change the enroll handed the stock writer. */
    const stockDelta = async () => (await jest.mocked(changeProgramStockWith).mock.calls[0][2](mockTx as never)).delta;

    beforeEach(() => {
        mockDb.program.findUnique.mockResolvedValue(freeToMembers());
        jest.mocked(isMembershipFeeSettledThrough).mockResolvedValue(true);
    });

    it('seats a covered member at once, takes the seat off sale, and confirms it by email', async () => {
        await enroll(parent);
        expect(isMembershipFeeSettledThrough).toHaveBeenCalledWith(KID, mockCoverage);
        expect(enrollPlace).toHaveBeenCalledWith(mockTx, KEY, true, LEAD, { pendingSince: null, enrollmentBasis: 'COMP', claimedAtZeroPrice: true, seatTakenWithoutSaleAt: expect.any(Date) });
        expect(sendNotification).toHaveBeenCalledWith(KID, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' });
        expect(await stockDelta()).toBe(-1);
    });

    it('takes no seat off sale on a program without a capacity', async () => {
        mockDb.program.findUnique.mockResolvedValue(freeToMembers({ maxParticipants: null }));
        await enroll(parent);
        expect(enrollPlace).toHaveBeenCalledWith(mockTx, KEY, true, LEAD, { pendingSince: null, enrollmentBasis: 'COMP', claimedAtZeroPrice: true });
        expect(await stockDelta()).toBe(0);
    });

    it('needs no payment link', async () => {
        mockDb.program.findUnique.mockResolvedValue(freeToMembers({ shopifyVariantId: null }));
        await enroll(parent);
        expect(enrollPlace).toHaveBeenCalledWith(mockTx, KEY, true, LEAD, expect.objectContaining({ enrollmentBasis: 'COMP' }));
    });

    it('seats a returning member the same way', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'WITHDRAWN' });
        await enroll(parent);
        expect(reenrollPlace).toHaveBeenCalledWith(mockTx, KEY, true, LEAD, expect.objectContaining({ enrollmentBasis: 'COMP', seatTakenWithoutSaleAt: expect.any(Date) }));
    });

    it('leaves a non-member, or a member not covered through the program\'s year, to pay', async () => {
        jest.mocked(isMembershipFeeSettledThrough).mockResolvedValue(false);
        await enroll(parent);
        expect(enrollPlace).toHaveBeenCalledWith(mockTx, KEY, false, LEAD, {});
        expect(await stockDelta()).toBe(0);
    });

    it('does not read a blank member price as $0', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ orgMemberPriceCents: null }));
        await enroll(parent);
        expect(enrollPlace).toHaveBeenCalledWith(mockTx, KEY, false, LEAD, {});
    });

    it('still refuses a full program, one closed to enrollment, and a family without an emergency contact', async () => {
        jest.mocked(lockProgramForClaim).mockRejectedValueOnce(new ProgramCapacityError(0));
        await expect(enroll(parent)).rejects.toThrow(ProgramCapacityError);
        mockDb.program.findUnique.mockResolvedValue(freeToMembers({ enrollmentStatus: 'CLOSED' }));
        expect(await enroll(parent)).toEqual({ refused: { status: 400, error: ENROLLMENT_CLOSED, requiresOverride: true } });
        jest.mocked(householdMayEnrol).mockResolvedValueOnce(false);
        expect(await enroll(parent)).toEqual({ refused: { status: 400, error: 'no contact' } });
        expect(enrollPlace).not.toHaveBeenCalled();
    });

    it('leaves an earlier unpaid claim unpaid', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'PENDING' });
        expect(await enroll(parent)).toEqual({ refused: { status: 409, error: ALREADY_ENROLLED } });
        expect(changeProgramStockWith).not.toHaveBeenCalled();
    });

    it('keeps a hand enrollment on its own path, with one stock change', async () => {
        await enroll(board, { basis: 'OUTSIDE_PAYMENT' });
        expect(enrollPlace).toHaveBeenCalledWith(mockTx, KEY, false, BOARD, {});
        expect(enrollByHandIn).toHaveBeenCalledTimes(1);
    });
});

describe('enrollParticipant: the confirmation when someone is added by hand', () => {
    it.each([
        ['with the payment still owed', null],
        ['on a payment made outside the store', 'OUTSIDE_PAYMENT'],
        ['as a comp', 'COMP'],
    ] as const)('sends one enrollment confirmation for the person added %s', async (_label, basis) => {
        expect(await enroll(board, { basis })).toMatchObject({ enrollment: expect.anything() });
        expect(sendNotification).toHaveBeenCalledTimes(1);
        expect(sendNotification).toHaveBeenCalledWith(KID, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' });
        expect(sendHandEnrollmentConfirmation).not.toHaveBeenCalled();
    });

    it('sends nothing when the enrollment is refused', async () => {
        jest.mocked(hasHouseholdConflict).mockResolvedValueOnce(true);
        expect(await enroll(board, { basis: 'COMP' })).toHaveProperty('refused');
        mockDb.program.findUnique.mockResolvedValue(program({ enrollmentStatus: 'CLOSED' }));
        expect(await enroll(board)).toHaveProperty('refused');
        mockDb.program.findUnique.mockResolvedValue(program());
        jest.mocked(lockProgramForClaim).mockRejectedValueOnce(new ProgramCapacityError(0));
        await expect(enroll(board, { basis: 'COMP' })).rejects.toThrow(ProgramCapacityError);
        expect(sendNotification).not.toHaveBeenCalled();
        expect(sendHandEnrollmentConfirmation).not.toHaveBeenCalled();
    });
});

describe('exitParticipant', () => {
    const unpaid = { OR: [{ status: 'PENDING' }, NEVER_PAID_FREE_PLACE] };
    const exit = (actor: EnrollmentActor, request: { reason?: string; mode?: 'remove' | 'withdraw' } = {}) =>
        exitParticipant(PROGRAM_ID, KID, { reason: request.reason ?? '', mode: request.mode }, actor);

    beforeEach(() => {
        jest.mocked(householdLeadship).mockResolvedValue({ householdId: 4, isLead: true });
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'PENDING' });
        mockDb.person.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) =>
            (where.id === BOARD ? { isBoardMember: true, householdId: 9 } : { ...child, ...(where.id === LEAD && adult) }));
    });

    it('refuses a missing program, and a lead of another household', async () => {
        mockDb.program.findUnique.mockResolvedValueOnce(null);
        expect(await exit(parent)).toEqual({ refused: { status: 404, error: 'Program not found' } });
        jest.mocked(householdLeadship).mockResolvedValue({ householdId: 5, isLead: true });
        expect(await exit(parent)).toEqual({ refused: { status: 403, error: 'Forbidden: Not authorized to remove this participant' } });
    });

    it('refuses a minor withdrawing themselves', async () => {
        expect(await exitParticipant(PROGRAM_ID, KID, { reason: '', mode: undefined }, { ...parent, id: KID }))
            .toEqual({ refused: { status: 403, error: 'A household lead must withdraw a participant under 18.' } });
    });

    it('treats a missing or withdrawn place as already gone, and refuses a reserved one', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValueOnce(null);
        expect(await exit(parent)).toEqual({ idempotent: true });
        mockDb.programParticipant.findUnique.mockResolvedValueOnce({ status: 'WITHDRAWN' });
        expect(await exit(parent)).toEqual({ idempotent: true });
        mockDb.programParticipant.findUnique.mockResolvedValueOnce({ status: 'RESERVED' });
        expect(await exit(parent)).toEqual({ refused: { status: 409, error: RESERVED_PLACE } });
    });

    it('removes a PENDING place and withdraws an ACTIVE one unless told otherwise', async () => {
        await exit(parent);
        expect(deleteAndReleaseHold).toHaveBeenCalledWith(PROGRAM_ID, KID, expect.anything(), { AND: [{ status: 'PENDING' }, unpaid] }, expect.anything());
        mockDb.programParticipant.findUnique.mockResolvedValueOnce({ status: 'ACTIVE' });
        await exit(board, { reason: 'moved away' });
        expect(withdrawParticipant).toHaveBeenCalledWith(PROGRAM_ID, KID, expect.anything(), { AND: [{ status: 'ACTIVE' }, {}] }, expect.anything());
        await exit(board, { mode: 'withdraw' });
        expect(withdrawParticipant).toHaveBeenCalledTimes(2);
    });

    it('lets the program\'s leader end only a PENDING place or a free program\'s never-paid one', async () => {
        mockDb.program.findUnique.mockResolvedValue(program({ leadMentorId: 55 }));
        await exitParticipant(PROGRAM_ID, KID, { reason: '', mode: undefined }, { ...stranger, id: 55 });
        expect(deleteAndReleaseHold).toHaveBeenLastCalledWith(PROGRAM_ID, KID, expect.anything(), { AND: [{ status: 'PENDING' }, unpaid] }, expect.anything());
    });

    describe('a $0 member place', () => {
        const zeroPrice = expect.objectContaining({ claimedAtZeroPrice: true, shopifyOrderId: null, wasOrgMemberAtApproval: null });
        const allowed = { AND: [{ status: 'ACTIVE' }, { OR: [unpaid, zeroPrice] }] };
        const refused = { AND: [{ status: 'ACTIVE' }, unpaid] };
        const filter = () => jest.mocked(withdrawParticipant).mock.lastCall?.[3];

        beforeEach(() => mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'ACTIVE', claimedAtZeroPrice: true }));

        it('may be ended by a lead of its household, by either exit', async () => {
            expect(await exit(parent)).toEqual({});
            expect(filter()).toEqual(allowed);
            await exit(parent, { mode: 'remove' });
            expect(jest.mocked(deleteAndReleaseHold).mock.lastCall?.[3]).toEqual(allowed);
        });

        it('may be ended by a lead who also leads the program or sits on the Board', async () => {
            mockDb.program.findUnique.mockResolvedValue(program({ leadMentorId: LEAD }));
            jest.mocked(hasHouseholdConflict).mockResolvedValueOnce(true);
            await exit({ ...parent, isBoardMember: true });
            expect(filter()).toEqual(allowed);
        });

        it('gives the program\'s leader nothing new', async () => {
            jest.mocked(householdLeadship).mockResolvedValue({ householdId: 5, isLead: true });
            mockDb.program.findUnique.mockResolvedValue(program({ leadMentorId: 55 }));
            jest.mocked(withdrawParticipant).mockResolvedValueOnce(null);
            expect(await exit({ ...stranger, id: 55 })).toEqual({ refused: { status: 403, error: 'Only the Board removes this place.' } });
            expect(filter()).toEqual(refused);
        });

        it('sends an adult who is not a lead to one, and never calls the place paid', async () => {
            jest.mocked(householdLeadship).mockResolvedValue({ householdId: 4, isLead: false });
            jest.mocked(withdrawParticipant).mockResolvedValueOnce(null);
            expect(await exitParticipant(PROGRAM_ID, LEAD, { reason: '', mode: undefined }, parent))
                .toEqual({ refused: { status: 403, error: 'A lead of your household must give up this place.' } });
            expect(filter()).toEqual(refused);
        });
    });

    it.each([
        ['a household lead', parent, '', 403, 'Only the Board can withdraw this person from this program; ask them.'],
        ['the Board without a reason', board, '', 400, 'A written reason is required to remove this place.'],
        ['an administrator', { ...stranger, isSysadmin: true }, 'why', 403, 'Only the Board removes this place.'],
    ])('refuses %s a paid place', async (_label, actor, reason, status, error) => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'ACTIVE' });
        jest.mocked(withdrawParticipant).mockResolvedValueOnce(null);
        expect(await exit(actor, { reason })).toEqual({ refused: { status, error } });
    });

    it('refuses Board staff a paid place in their own household', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'ACTIVE' });
        jest.mocked(hasHouseholdConflict).mockResolvedValueOnce(true);
        jest.mocked(withdrawParticipant).mockResolvedValueOnce(null);
        expect(await exit(board, { reason: 'why' })).toEqual({ refused: { status: 403, error: expect.stringMatching(/in your own household/) } });
    });

    it('says the place changed when it moved off its status mid-request, and is idempotent once it is gone', async () => {
        jest.mocked(deleteAndReleaseHold).mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'P2025' }));
        mockDb.programParticipant.findUnique.mockResolvedValueOnce({ status: 'PENDING' }).mockResolvedValueOnce({ status: 'PENDING' });
        expect(await exit(parent)).toEqual({ refused: { status: 409, error: expect.stringMatching(/^This place changed/) } });
        jest.mocked(deleteAndReleaseHold).mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'P2025' }));
        mockDb.programParticipant.findUnique.mockResolvedValueOnce({ status: 'PENDING' }).mockResolvedValueOnce(null);
        expect(await exit(parent)).toEqual({ idempotent: true });
    });

    it('warns staff only when a released seat failed to reach Shopify', async () => {
        mockState.exit = { enrollment: { status: 'PENDING' }, released: true, shopifyOk: false };
        expect(await exit(board)).toEqual({ warning: expect.stringMatching(/^Participant removed, but the Shopify inventory release failed/) });
        expect(await exit(parent)).toEqual({});
    });

    it('advises staff to restock a paid seat freed on a capped, tracked, on-sale program', async () => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'ACTIVE' });
        mockDb.program.findUnique.mockImplementation(async ({ select }: { select?: unknown }) => (select ? { shopifyStockCarry: 0 } : program()));
        expect(await exit(board, { reason: 'why' })).toEqual({ notice: expect.stringMatching(/^Seat freed\./) });
        mockDb.program.findUnique.mockImplementation(async ({ select }: { select?: unknown }) => (select ? { shopifyStockCarry: -1 } : program()));
        expect(await exit(board, { reason: 'why' })).toEqual({});
    });
});
