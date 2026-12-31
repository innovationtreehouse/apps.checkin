/**
 * @jest-environment node
 *
 * Nobody replaces a budget bucket's owner who is in their own household, including an owner
 * who was named after the first read and is found only once the bucket is locked.
 */
import { setBucketOwner } from '../budgetOwners';

const ACTOR = 1;
const SPOUSE = 2;
const OUTSIDER = 3;
const OTHER_OUTSIDER = 4;
const BUCKET = 7;
const mockHouseholds: Record<number, number> = { 1: 10, 2: 10, 3: 20, 4: 30 };

const mockTx = {
    person: { findFirst: jest.fn(), findUnique: jest.fn(), findUniqueOrThrow: jest.fn() },
    budgetOwner: { update: jest.fn(), findUniqueOrThrow: jest.fn(), findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
    $queryRaw: jest.fn(),
};
const mockPerson = async ({ where }: { where: { id: number } }) => (where.id in mockHouseholds ? { householdId: mockHouseholds[where.id] } : null);
jest.mock('@/lib/quickbooks/client', () => ({ getQuickBooks: jest.fn() }));
jest.mock('@/lib/household/archiveGuard', () => ({
    ...jest.requireActual('@/lib/household/archiveGuard'),
    lockLiveHouseholds: jest.fn(),
    lockLiveHouseholdsOf: jest.fn(),
}));
jest.mock('@checkin/expense', () => ({ holdBucketLines: jest.fn(), unfinishedBucketUses: jest.fn() }));
jest.mock('@checkin/bulk-donation', () => ({ unfinishedBucketUses: jest.fn() }));
jest.mock('@checkin/income', () => ({ unfinishedBucketUses: jest.fn() }));
jest.mock('@/lib/membership/positionCheck', () => ({ gatePositionCheck: jest.fn(async () => null), emailAfterAssignment: jest.fn() }));
jest.mock('@/lib/emailOutbox', () => ({ enqueueToPerson: jest.fn(async () => 100), deliverOutbox: jest.fn() }));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: { findUnique: (a: { where: { id: number } }) => mockPerson(a), findFirst: (a: { where: { id: number } }) => mockPerson(a) },
        budgetOwner: {
            // The read before the lock: the bucket has no owner yet.
            findUnique: async ({ select }: { select: Record<string, unknown> }) =>
                ('treasurers' in select ? { owner: null, treasurers: [] } : { isOrgLevel: false, archivedAt: null, ownerId: null }),
        },
        $transaction: (fn: (t: typeof mockTx) => Promise<unknown>) => fn(mockTx),
    },
}));

/** The actor names an outsider, and the locked row turns out to be owned by `ownerUnderLock`. */
function nameOwnerWhen(ownerUnderLock: number) {
    const row = { name: 'Robotics', ownerId: ownerUnderLock };
    mockTx.budgetOwner.findUniqueOrThrow.mockResolvedValue(row);
    mockTx.budgetOwner.findUnique.mockResolvedValue(row);
    return setBucketOwner(ACTOR, BUCKET, OUTSIDER);
}

beforeEach(() => {
    jest.clearAllMocks();
    mockTx.$queryRaw.mockResolvedValue([{ isOrgLevel: false, archivedAt: null }]);
    mockTx.auditLog.create.mockResolvedValue({ id: 77 });
    mockTx.person.findUnique.mockImplementation(mockPerson);
    mockTx.person.findFirst.mockImplementation(async (a: { where: { id: number } }) => ({ ...(await mockPerson(a)), dateOfBirth: new Date('1980-05-01') }));
    mockTx.person.findUniqueOrThrow.mockResolvedValue({ householdJoinPending: false, _count: { accounts: 1 } });
});

it('an owner outside the household, named meanwhile, is replaced', async () => {
    await nameOwnerWhen(OTHER_OUTSIDER);
    expect(mockTx.budgetOwner.update).toHaveBeenCalledWith({ where: { id: BUCKET }, data: { ownerId: OUTSIDER } });
});

it("an owner in the actor's household, named meanwhile, is not replaced", async () => {
    const refusal = await nameOwnerWhen(SPOUSE).then(() => null, (e: unknown) => e);
    expect(mockTx.budgetOwner.update).not.toHaveBeenCalled();
    expect(refusal).toMatchObject({ status: 403 });
});
