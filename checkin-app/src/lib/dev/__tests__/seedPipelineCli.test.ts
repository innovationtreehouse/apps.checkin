/**
 * @jest-environment node
 */
import { getExpenseSettings, updateExpenseSettings, DEFAULT_EXPENSE_SETTINGS } from "@checkin/expense";
import { fixtureClient } from "@/lib/dev/fixtureClient";
import { seedExpenseThresholds, seedPipelineFromCli } from "../seedPipeline";

jest.mock("@checkin/expense", () => ({
    ...jest.requireActual("@checkin/expense"),
    getExpenseSettings: jest.fn(),
    updateExpenseSettings: jest.fn(),
}));
jest.mock("@/lib/components/host", () => ({ getOrg: async () => ({ id: "org-1" }) }));

describe("seedPipelineFromCli", () => {
    // Every other call on the default prisma mock rejects, so seeding past the check would fail the test.
    it("skips when the scenario's people and buckets are not all there", async () => {
        jest.spyOn(fixtureClient.person, "count").mockResolvedValue(4);
        jest.spyOn(fixtureClient.budgetOwner, "count").mockResolvedValue(1);

        await expect(seedPipelineFromCli(fixtureClient)).resolves.toBe("Receipt pipeline skipped: run the dashboard reset");
    });
});

describe("seedExpenseThresholds", () => {
    const board = { id: 7, name: "Board Member", isBoardMember: true, roles: [] };
    beforeEach(() => {
        process.env.EXPENSE_DATABASE_URL = "postgres://expense";
        jest.mocked(getExpenseSettings).mockReset();
        jest.mocked(updateExpenseSettings).mockReset();
        jest.spyOn(fixtureClient.person, "findUniqueOrThrow").mockResolvedValue(board as never);
    });
    afterEach(() => delete process.env.EXPENSE_DATABASE_URL);

    it("sets the thresholds as a Board member when they are unset", async () => {
        jest.mocked(getExpenseSettings).mockResolvedValue(DEFAULT_EXPENSE_SETTINGS);

        await seedExpenseThresholds(fixtureClient);

        expect(updateExpenseSettings).toHaveBeenCalledWith(
            "org-1",
            { capitalReviewEnabled: true, capitalTotalThresholdCents: 200000, capitalLineItemThresholdCents: 50000 },
            { id: 7, name: "Board Member", isFinance: false, isBoard: true },
        );
    });

    it("keeps thresholds someone has set", async () => {
        jest.mocked(getExpenseSettings).mockResolvedValue({ ...DEFAULT_EXPENSE_SETTINGS, capitalTotalThresholdCents: 100 });

        await seedExpenseThresholds(fixtureClient);

        expect(updateExpenseSettings).not.toHaveBeenCalled();
    });

    it("does nothing without an expense database", async () => {
        delete process.env.EXPENSE_DATABASE_URL;

        await seedExpenseThresholds(fixtureClient);

        expect(getExpenseSettings).not.toHaveBeenCalled();
    });
});
