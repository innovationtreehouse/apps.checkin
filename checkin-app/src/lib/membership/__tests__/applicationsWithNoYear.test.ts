/**
 * @jest-environment node
 */
import prisma from "@/lib/prisma";
import { listApplicationsWithNoYear, offeredYears, setApplicationYear } from "@/lib/membership/applicationsWithNoYear";

const tx = {
    orgMembershipProcess: { updateMany: jest.fn(), findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
};

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        orgMembershipProcess: { findMany: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
        membershipYearVariant: { findMany: jest.fn() },
        $transaction: jest.fn(),
    },
}));

const findProcesses = jest.mocked(prisma.orgMembershipProcess.findMany);
const findSettings = jest.mocked(prisma.boardSettings.findUnique);
const findVariants = jest.mocked(prisma.membershipYearVariant.findMany);
jest.mocked(prisma.$transaction).mockImplementation(((cb: (t: typeof tx) => unknown) => cb(tx)) as unknown as typeof prisma.$transaction);

const BOUNDARY = new Date("2000-09-01T00:00:00Z");
/** 2025-2026 is in progress on this day, so 2026 is the next year. */
const NOW = new Date("2026-03-01T12:00:00Z");

/** Variant rows answer the `lte` the caller asks for, as the database would. */
function variantYears(...years: number[]) {
    findVariants.mockImplementation(((arg: { where: { membershipYear: { lte: number } } }) =>
        Promise.resolve(years.filter((y) => y <= arg.where.membershipYear.lte).map((membershipYear) => ({ membershipYear })))) as unknown as typeof prisma.membershipYearVariant.findMany);
}

beforeEach(() => {
    jest.clearAllMocks();
    findSettings.mockResolvedValue({ orgMembershipYearBoundary: BOUNDARY } as Awaited<ReturnType<typeof prisma.boardSettings.findUnique>>);
    variantYears(2023, 2024, 2025, 2026, 2027);
    tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 1 });
});

describe("offeredYears", () => {
    it("offers every ended year with a variant, plus the year in progress and the next", async () => {
        await expect(offeredYears(NOW)).resolves.toEqual([2023, 2024, 2025, 2026]);
    });

    it("skips a year whose variant isn't set", async () => {
        variantYears(2024, 2026);
        await expect(offeredYears(NOW)).resolves.toEqual([2024, 2026]);
    });

    it("offers nothing when no boundary is set", async () => {
        findSettings.mockResolvedValue({ orgMembershipYearBoundary: null } as Awaited<ReturnType<typeof prisma.boardSettings.findUnique>>);
        await expect(offeredYears(NOW)).resolves.toEqual([]);
        expect(findVariants).not.toHaveBeenCalled();
    });
});

describe("listApplicationsWithNoYear", () => {
    it("asks only for paid joining applications and renewals with no year", async () => {
        findProcesses.mockResolvedValue([]);
        await listApplicationsWithNoYear();
        expect(findProcesses).toHaveBeenCalledWith(
            expect.objectContaining({ where: { kind: { in: ["INITIAL", "RENEWAL"] }, paidAt: { not: null }, appliesToYear: null } }),
        );
    });

    // The route's view grants internal, which covers Household's address lines, so this select is what keeps them out.
    it("selects only the listed fields and the household's id and name", async () => {
        findProcesses.mockResolvedValue([]);
        await listApplicationsWithNoYear();
        expect(findProcesses).toHaveBeenCalledWith(
            expect.objectContaining({
                select: { id: true, kind: true, paidAt: true, shopifyOrderId: true, orgMembership: { select: { household: { select: { id: true, name: true } } } } },
            }),
        );
    });
});

describe("setApplicationYear", () => {
    it("writes the year only while the row is still paid with none, with an audit row naming the Board member", async () => {
        await expect(setApplicationYear(12, 2024, 7, NOW)).resolves.toEqual({ id: 12, appliesToYear: 2024 });
        expect(tx.orgMembershipProcess.updateMany).toHaveBeenCalledWith({
            where: { id: 12, kind: { in: ["INITIAL", "RENEWAL"] }, paidAt: { not: null }, appliesToYear: null },
            data: { appliesToYear: 2024 },
        });
        expect(tx.auditLog.create).toHaveBeenCalledWith({
            data: {
                actorId: 7,
                actorSystem: null,
                action: "EDIT",
                tableName: "OrgMembershipProcess",
                affectedEntityId: 12,
                oldData: { appliesToYear: null },
                newData: { appliesToYear: 2024, source: "Applications with no year" },
            },
        });
    });

    it.each([
        ["a year past next year", 2027],
        ["a typo", 2062],
        ["a year with no variant", 2022],
    ])("refuses %s with a 400 naming the years it may set, and writes nothing", async (_label, year) => {
        await expect(setApplicationYear(12, year, 7, NOW)).rejects.toMatchObject({
            status: 400,
            message: `${year} isn't a year you can set. The years you can set are: 2023-2024, 2024-2025, 2025-2026, 2026-2027.`,
        });
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it("refuses every year when no boundary is set", async () => {
        findSettings.mockResolvedValue({ orgMembershipYearBoundary: null } as Awaited<ReturnType<typeof prisma.boardSettings.findUnique>>);
        await expect(setApplicationYear(12, 2025, 7, NOW)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/no membership year boundary is set/) });
    });

    it("409s a row that already has a year, naming it, with no audit row", async () => {
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });
        tx.orgMembershipProcess.findUnique.mockResolvedValue({ appliesToYear: 2025 });
        await expect(setApplicationYear(12, 2024, 7, NOW)).rejects.toMatchObject({
            status: 409,
            message: "Application #12 already has the year 2025-2026. Reload the list.",
        });
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it("409s a row that is no longer a paid joining application or renewal", async () => {
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });
        tx.orgMembershipProcess.findUnique.mockResolvedValue({ appliesToYear: null });
        await expect(setApplicationYear(12, 2024, 7, NOW)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/not a paid joining application or renewal/) });
    });

    it("404s an application that doesn't exist", async () => {
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });
        tx.orgMembershipProcess.findUnique.mockResolvedValue(null);
        await expect(setApplicationYear(99, 2024, 7, NOW)).rejects.toMatchObject({ status: 404, message: "Application #99 was not found." });
    });
});
