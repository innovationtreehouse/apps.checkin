import { expenseWaitingToPost, getExpenseSettings } from "@checkin/expense";
import { inKindWaitingToPost } from "@checkin/bulk-donation";
import { incomeWaitingToPost } from "@checkin/income";
import { postingAging } from "@/lib/finance/postingAging";

jest.mock("@checkin/expense", () => ({ expenseWaitingToPost: jest.fn(), getExpenseSettings: jest.fn() }));
jest.mock("@checkin/bulk-donation", () => ({ inKindWaitingToPost: jest.fn() }));
jest.mock("@checkin/income", () => ({ incomeWaitingToPost: jest.fn() }));
jest.mock("@/lib/components/host", () => ({ getOrg: jest.fn(async () => ({ id: "org-1" })) }));

const NOW = new Date("2026-12-12T12:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

function threshold(days: number) {
    jest.mocked(getExpenseSettings).mockResolvedValue({
        capitalReviewEnabled: true, capitalTotalThresholdCents: null, capitalLineItemThresholdCents: null, boardReviewTotalCents: 200_000, noteInLieuLimitCents: 5_000,
        everydayTotalLimitCents: 50_000, everydayItemLimitCents: 25_000, qbMatchWindowDays: 7, qbMaxCreatesPerRun: 25, qbMaxCreatesPerDay: 50,
        qbWaitWarningDays: days,
    });
}

const LIBRARY_DATABASES = ["EXPENSE_DATABASE_URL", "BULK_DONATION_DATABASE_URL", "INCOME_DATABASE_URL"];
const saved = { ...process.env };
afterEach(() => {
    process.env = { ...saved };
});

beforeEach(() => {
    jest.clearAllMocks();
    for (const name of LIBRARY_DATABASES) process.env[name] = "postgres://test";
    threshold(7);
    jest.mocked(expenseWaitingToPost).mockResolvedValue([{ id: "e-new", readyAt: daysAgo(2) }, { id: "e-old", readyAt: daysAgo(12) }]);
    jest.mocked(inKindWaitingToPost).mockResolvedValue([{ id: "receipt:4", readyAt: daysAgo(9.5) }, { id: "manual:5", readyAt: daysAgo(7) }]);
    jest.mocked(incomeWaitingToPost).mockResolvedValue([{ id: "31", readyAt: daysAgo(20) }]);
});

describe("postingAging", () => {
    it("lists the records past the threshold across every lane, oldest first, with each one's age and lane", async () => {
        expect(await postingAging(NOW)).toEqual({
            thresholdDays: 7,
            aged: [
                { lane: "income", id: "31", readyAt: daysAgo(20), ageDays: 20 },
                { lane: "expense", id: "e-old", readyAt: daysAgo(12), ageDays: 12 },
                { lane: "in-kind", id: "receipt:4", readyAt: daysAgo(9.5), ageDays: 9 },
            ],
        });
        expect(expenseWaitingToPost).toHaveBeenCalledWith("org-1");
        expect(incomeWaitingToPost).toHaveBeenCalledWith("org-1");
    });

    it("leaves out a record at or under the threshold", async () => {
        const ids = (await postingAging(NOW)).aged.map((r) => r.id);
        expect(ids).not.toContain("manual:5");
        expect(ids).not.toContain("e-new");
    });

    it("counts by the org's threshold", async () => {
        threshold(10);
        expect((await postingAging(NOW)).aged.map((r) => r.id)).toEqual(["31", "e-old"]);
        threshold(1);
        expect((await postingAging(NOW)).aged).toHaveLength(5);
    });

    it("reads no lane whose library has no database here, and falls back to the default threshold", async () => {
        for (const name of LIBRARY_DATABASES) delete process.env[name];
        expect(await postingAging(NOW)).toEqual({ thresholdDays: 7, aged: [] });
        expect(expenseWaitingToPost).not.toHaveBeenCalled();
        expect(getExpenseSettings).not.toHaveBeenCalled();
    });

    it("counts nothing when no lane has a record waiting", async () => {
        for (const read of [expenseWaitingToPost, inKindWaitingToPost, incomeWaitingToPost]) jest.mocked(read).mockResolvedValue([]);
        expect(await postingAging(NOW)).toEqual({ thresholdDays: 7, aged: [] });
    });
});
