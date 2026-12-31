/**
 * @jest-environment node
 */
/**
 * peopleWithUnmarkedCheck: the four groups it gathers, and who it leaves out. Prisma
 * and the Compliance rules it reuses are mocked.
 */
import { peopleWithUnmarkedCheck } from '@/lib/membership/unmarkedChecks';
import { checkValidFor } from '@/lib/membership/checkStanding';
import { failingCheckHouseholds, type HouseholdReason } from '@/lib/membership/compliance/households';
import { peopleOwingCheck } from '@/lib/membership/compliance/people';

function mockMakeDb() {
    return { person: { findMany: jest.fn() }, orgMembershipProcess: { findMany: jest.fn() } };
}
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: mockMakeDb() }));
jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn().mockResolvedValue(new Date('2026-10-01')) }));
jest.mock('@/lib/membership/checkStanding', () => ({ checkValidFor: jest.fn() }));
jest.mock('@/lib/membership/compliance/policy', () => ({ loadCompliancePolicy: jest.fn().mockResolvedValue({}) }));
jest.mock('@/lib/membership/compliance/households', () => ({ failingCheckHouseholds: jest.fn() }));
jest.mock('@/lib/membership/compliance/people', () => ({ peopleOwingCheck: jest.fn() }));

const db = jest.requireMock<{ default: ReturnType<typeof mockMakeDb> }>('@/lib/prisma').default;

type Member = { id: number; householdId: number; isHouseholdLead: boolean; dateOfBirth: Date | null; lastBackgroundCheck: Date | null };
type Review = { subjectPersonId: number | null; requestedForHouseholdId?: number; status?: string; bgConsentAt?: Date | null };

const member = (id: number, over: Partial<Member> = {}): Member =>
    ({ id, householdId: 10, isHouseholdLead: false, dateOfBirth: new Date('1980-01-01'), lastBackgroundCheck: null, ...over });

/** Wires the reads: one application over `applying`, the Compliance answers, and the reviews on file. */
function given({ applying = [], others = [], owing = [], stale = [], unstarted = [], reviews = [] }: {
    applying?: Member[]; others?: Member[]; owing?: number[]; stale?: number[]; unstarted?: number[]; reviews?: Review[];
}) {
    jest.mocked(peopleOwingCheck).mockResolvedValue({
        needingCheck: owing.map((personId) => ({ personId, name: '', householdId: 1, programId: null, programName: null, reason: 'PERSON_BG_NEEDED', programs: [] })),
        missingDob: [],
    });
    jest.mocked(failingCheckHouseholds).mockResolvedValue(new Map<number, HouseholdReason[]>([...stale.map((id): [number, HouseholdReason[]] => [id, ['STALE_BG']]), [99, ['BG_DISPUTED']]]));
    const everyone = [...applying, ...others];
    db.person.findMany.mockImplementation(async ({ where }: { where: { id?: { in: number[] }; householdId?: { in: number[] } } }) =>
        everyone.filter((p) => (where.id ? where.id.in.includes(p.id) : where.householdId?.in.includes(p.householdId) && p.isHouseholdLead)));
    db.orgMembershipProcess.findMany.mockImplementation(async ({ where }: { where: { kind: unknown; bgConsentAt?: null } }) => {
        if (where.kind !== 'PERSON_BG') return applying.length ? [{ id: 40, kind: 'INITIAL', appliesToYear: null, membershipYear: 2026, orgMembership: { household: { householdMembers: applying } } }] : [];
        if (where.bgConsentAt === null) return unstarted.map((subjectPersonId) => ({ subjectPersonId }));
        return reviews.map((r) => ({ status: 'PENDING_BG_REVIEW', bgConsentAt: new Date(), requestedForHouseholdId: null, ...r }));
    });
}

beforeEach(() => { jest.mocked(checkValidFor).mockResolvedValue(new Date('2026-01-01')); });

describe('peopleWithUnmarkedCheck', () => {
    it('offers the adults of an applying household, leaving out the cleared and anyone not known to be an adult', async () => {
        given({ applying: [
            member(1, { isHouseholdLead: true, dateOfBirth: null }),
            member(2),
            member(3, { lastBackgroundCheck: new Date('2026-06-01') }),
            member(4, { dateOfBirth: null }),
            member(5, { dateOfBirth: new Date('2015-01-01') }),
        ] });
        await expect(peopleWithUnmarkedCheck()).resolves.toEqual([1, 2]);
    });

    it('offers everyone Compliance says needs a check, the leads of a stale household, and an unstarted review\'s person, each once', async () => {
        given({
            others: [member(6), member(7, { householdId: 20, isHouseholdLead: true }), member(8, { householdId: 20 }), member(9), member(11, { householdId: 99, isHouseholdLead: true })],
            owing: [6, 9], stale: [20], unstarted: [9],
            reviews: [{ subjectPersonId: 9, bgConsentAt: null }],
        });
        await expect(peopleWithUnmarkedCheck()).resolves.toEqual([6, 7, 9]);
    });

    it('leaves out known minors and anyone a started or blocked review covers', async () => {
        given({
            others: [member(6, { dateOfBirth: new Date('2015-01-01') }), member(7), member(8), member(9)],
            owing: [6, 7, 8, 9],
            reviews: [{ subjectPersonId: 7 }, { subjectPersonId: 8, status: 'BLOCKED', bgConsentAt: null }],
        });
        await expect(peopleWithUnmarkedCheck()).resolves.toEqual([9]);
    });

    it("a review naming nobody covers its household's leads, not its other adults", async () => {
        given({ applying: [member(1, { isHouseholdLead: true }), member(2)], reviews: [{ subjectPersonId: null, requestedForHouseholdId: 10 }] });
        await expect(peopleWithUnmarkedCheck()).resolves.toEqual([2]);
    });

    it('never reads denied or archived households', async () => {
        given({ others: [member(6)], owing: [6] });
        await peopleWithUnmarkedCheck();
        expect(db.person.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: { in: [6] }, household: { archivedAt: null }, NOT: { household: { orgMembership: { status: 'DENIED' } } } },
        }));
    });
});
