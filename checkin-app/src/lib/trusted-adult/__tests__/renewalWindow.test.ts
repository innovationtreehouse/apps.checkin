const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ archivedAt: null }]),
    orgMembership: { count: jest.fn().mockResolvedValue(0) },
    trustedAdultReview: { findFirst: jest.fn(), aggregate: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
    auditLog: { create: jest.fn() },
};
const mockDb = {
    trustedAdult: { findUnique: jest.fn().mockResolvedValue({ id: 3, householdId: 20, trustedAdultPersonId: null }) },
    trustedAdultReview: { findMany: jest.fn(), count: jest.fn().mockResolvedValue(0) },
    person: { findFirst: jest.fn().mockResolvedValue({ id: 1 }), findMany: jest.fn().mockResolvedValue([]) },
    household: { findUnique: jest.fn().mockResolvedValue(null), count: jest.fn().mockResolvedValue(1) },
    orgMembershipProcess: { findMany: jest.fn().mockResolvedValue([]) },
    programParticipant: { findMany: jest.fn().mockResolvedValue([]) },
    visit: { count: jest.fn().mockResolvedValue(0) },
    program: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    boardSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, get default() { return mockDb; } }));
jest.mock("@/lib/emailOutbox", () => ({
    enqueueToList: jest.fn().mockResolvedValue(41),
    enqueueToHouseholdLeads: jest.fn().mockResolvedValue([42]),
    deliverOutbox: jest.fn(),
}));
jest.mock("@/lib/navLibraryCounts", () => ({ collectLibraryCounts: jest.fn() }));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), resolveDisplayTimezone: jest.fn().mockResolvedValue("America/Chicago") }));

import { todoCounts } from "@/lib/nav/todoCounts";
import { renewTrustedAdult, runExpirySweep } from "@/lib/trusted-adult/service";
import type { AuthenticatedUser } from "@/types/auth";

const user = { id: 1, householdId: 20 } as AuthenticatedUser;

type Row = { id: number; trustedAdultId: number; householdId: number; reviewBy: Date; expiryWarningSentAt: Date | null };
type Range = { lt?: Date; gte?: Date };

/** Answers the approval queries from one row, applying the reviewBy bounds the caller asked for. */
function store(row: Row) {
    mockDb.trustedAdultReview.findMany.mockImplementation(({ where }: { where: { reviewBy: Range } }) => {
        const { lt, gte } = where.reviewBy;
        return Promise.resolve((!lt || row.reviewBy < lt) && (!gte || row.reviewBy >= gte) ? [row] : []);
    });
    tx.trustedAdultReview.updateMany.mockImplementation(({ data }: { data: { expiryWarningSentAt: Date } }) => {
        row.expiryWarningSentAt = data.expiryWarningSentAt;
        return Promise.resolve({ count: 1 });
    });
    tx.trustedAdultReview.aggregate.mockResolvedValue({ _max: { reviewBy: row.reviewBy } });
}

const approval = (reviewBy: string): Row => ({ id: 9, trustedAdultId: 3, householdId: 20, reviewBy: new Date(reviewBy), expiryWarningSentAt: null });
const expiringTodos = async () => (await todoCounts(user)).member.household.filter((t) => t.key.startsWith("trusted-adult-expiring"));

beforeEach(() => {
    tx.trustedAdultReview.findFirst.mockResolvedValue({ id: 9, status: "APPROVED" });
    tx.trustedAdultReview.create.mockResolvedValue({ id: 10 });
});
afterEach(() => jest.useRealTimers());

// Chicago is UTC-6 in winter and UTC-5 from 14 March 2027. Each `opens` is local midnight 30 days before the last day.
describe.each([
    ["a morning end", "2027-02-20T16:00:00.000Z", "2027-02-20", "2027-01-21T06:00:00.000Z"],
    ["an evening end, already the next day in UTC", "2027-02-21T02:00:00.000Z", "2027-02-20", "2027-01-21T06:00:00.000Z"],
    ["a window that crosses the clock change", "2027-04-01T04:30:00.000Z", "2027-03-31", "2027-03-01T06:00:00.000Z"],
])("the renewal window: %s", (_label, reviewBy, printed, opens) => {
    const open = new Date(opens);
    const lastClosed = new Date(open.getTime() - 1);
    // 19:00 on the 31st day before: UTC is already on the 30th.
    const eveningBefore = new Date(open.getTime() - 5 * 3600000);

    it.each([["in the evening", eveningBefore], ["in its last millisecond", lastClosed]])("is closed on the 31st day before, %s", async (_when, now) => {
        jest.useFakeTimers({ now });
        store(approval(reviewBy));

        await expect(renewTrustedAdult(3, 1)).rejects.toMatchObject({
            code: "wrong_phase",
            message: `This approval runs until ${printed}. You can renew it from 30 days before then.`,
        });
        expect(await runExpirySweep(now)).toMatchObject({ warned: 0 });
        expect(await expiringTodos()).toHaveLength(0);
    });

    it("opens with the 30th day before, for the renewal, the warning and the count", async () => {
        jest.useFakeTimers({ now: open });
        store(approval(reviewBy));

        await expect(renewTrustedAdult(3, 1)).resolves.toEqual({ id: 10 });
        expect(await runExpirySweep(open)).toMatchObject({ warned: 1 });
        expect(await expiringTodos()).toHaveLength(1);
    });

    it("warns once: a later sweep skips an approval already warned about", async () => {
        store(approval(reviewBy));

        expect(await runExpirySweep(open)).toMatchObject({ warned: 1 });
        expect(await runExpirySweep(new Date(open.getTime() + 86400000))).toMatchObject({ warned: 0 });
    });
});
