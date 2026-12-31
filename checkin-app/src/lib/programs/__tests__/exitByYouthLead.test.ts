/**
 * @jest-environment node
 *
 * A household lead who is under 18, or has no age on file, may not end another member's
 * place, as they may not enroll one. A known-adult lead may.
 */
import { exitParticipant, type EnrollmentActor } from '@/lib/programs/participantEnrollment';
import { deleteAndReleaseHold, withdrawParticipant } from '@/lib/program/capacity';

const PROGRAM_ID = 7;
const SIBLING = 20;
const LEAD = 30;
const HOUSEHOLD = 4;

const mockDb = {
    program: { findUnique: jest.fn() },
    person: { findUnique: jest.fn(), findFirst: jest.fn() },
    programParticipant: { findUnique: jest.fn() },
};
const mockToday = new Date('2026-12-08T00:00:00Z');
jest.mock('@/lib/prisma', () => ({ __esModule: true, get default() { return mockDb; } }));
jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn(async () => mockToday) }));
jest.mock('@/lib/household/archiveGuard', () => ({ lockLiveHouseholdsOf: jest.fn(async () => undefined) }));
jest.mock('@/lib/household/leads', () => ({
    householdHasAdultLead: jest.fn(async () => true),
    householdLeadship: jest.fn(async () => ({ householdId: 4, isLead: true })),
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
    programCoverageDate: jest.fn(async () => new Date('2027-09-01T00:00:00Z')),
}));
jest.mock('@/lib/programs/storeClosed', () => ({ isProgramStoreClosed: jest.fn(async () => false) }));
jest.mock('@/lib/notifications', () => ({ sendNotification: jest.fn(async () => true), sendHandEnrollmentConfirmation: jest.fn(async () => undefined) }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({ openPersonAgreementOnEngage: jest.fn(async () => undefined) }));
jest.mock('@/lib/shopify/stock', () => ({ changeProgramStockWith: jest.fn() }));
jest.mock('@/lib/program/capacity', () => ({
    ...jest.requireActual('@/lib/program/capacity'),
    lockProgramForClaim: jest.fn(async () => undefined),
    withdrawParticipant: jest.fn(async () => ({ enrollment: { status: 'ACTIVE' }, released: false, shopifyOk: true })),
    deleteAndReleaseHold: jest.fn(async () => ({ enrollment: { status: 'PENDING' }, released: false, shopifyOk: true })),
}));
jest.mock('@/lib/programs/enrollmentCommands', () => ({ enrollPlace: jest.fn(), reenrollPlace: jest.fn() }));
jest.mock('@/lib/programs/enrollByHand', () => ({ enrollByHandIn: jest.fn(), readMatchedOrder: jest.fn(), refuseUnusableOrder: jest.fn() }));

const lead: EnrollmentActor = { id: LEAD, isSysadmin: false, isBoardMember: false, isFinance: false };

/** The lead, whose age on file is `age`, ends their sibling's place. */
function endSiblingsPlace(age: { dateOfBirth?: Date; isDeclaredAdult?: boolean }) {
    const people: Record<number, unknown> = {
        [SIBLING]: { id: SIBLING, householdId: HOUSEHOLD, dateOfBirth: new Date('2015-01-01T00:00:00Z'), isDeclaredAdult: false, ageToCome: null },
        [LEAD]: { id: LEAD, householdId: HOUSEHOLD, isHouseholdLead: true, isBoardMember: false, dateOfBirth: null, isDeclaredAdult: false, ageToCome: null, ...age },
    };
    const byId = async ({ where }: { where: { id: number } }) => people[where.id] ?? null;
    mockDb.person.findUnique.mockImplementation(byId);
    mockDb.person.findFirst.mockImplementation(byId);
    return exitParticipant(PROGRAM_ID, SIBLING, { reason: '', mode: undefined }, lead);
}

beforeEach(() => {
    jest.clearAllMocks();
    mockDb.program.findUnique.mockResolvedValue({
        id: PROGRAM_ID, name: 'Robotics', phase: 'UPCOMING', enrollmentStatus: 'OPEN', orgMemberOnly: false, minAge: null, maxAge: null,
        startAt: new Date('2027-03-01T00:00:00Z'), offSaleAt: null, saleEndedAt: null, orgMemberPriceCents: 5000, nonOrgMemberPriceCents: 6000,
        shopifyVariantId: 'var-1', claimantShopifyVariantId: null, maxParticipants: 10, leadMentorId: null,
    });
    mockDb.programParticipant.findUnique.mockResolvedValue({ status: 'PENDING' });
});

it.each([
    ['an adult lead', { dateOfBirth: new Date('1980-01-01T00:00:00Z') }],
    ['a lead who only declared they are over 25', { isDeclaredAdult: true }],
])('%s ends an unpaid place in their household', async (_label, age) => {
    expect(await endSiblingsPlace(age)).not.toHaveProperty('refused');
    expect(deleteAndReleaseHold).toHaveBeenCalledTimes(1);
});

describe.each(['PENDING', 'ACTIVE'])('a %s place', (status) => {
    it.each([
        ['a lead under 18', { dateOfBirth: new Date('2010-01-01T00:00:00Z') }, "A household lead under 18 can't withdraw a participant."],
        ['a lead with no age on file', {}, 'Add your date of birth (or confirm you are over 25) before withdrawing someone.'],
    ])('%s is refused, and the place stays', async (_label, age, error) => {
        mockDb.programParticipant.findUnique.mockResolvedValue({ status });
        expect(await endSiblingsPlace(age)).toEqual({ refused: { status: 403, error } });
        expect(deleteAndReleaseHold).not.toHaveBeenCalled();
        expect(withdrawParticipant).not.toHaveBeenCalled();
    });
});
