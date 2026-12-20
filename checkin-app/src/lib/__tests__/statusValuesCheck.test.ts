/**
 * @jest-environment node
 */
import prisma from "@/lib/prisma";

const mockGroupBy = jest.fn();
const mockClient = new Proxy({}, { get: () => ({ groupBy: mockGroupBy }) });

jest.mock("@checkin/bulk-donation", () => ({ getPrisma: () => mockClient }));
jest.mock("@checkin/expense", () => ({ getPrisma: () => mockClient }));
jest.mock("@checkin/global-catalog", () => ({ getPrisma: () => mockClient }));
jest.mock("@checkin/income", () => ({ getPrisma: () => mockClient }));
jest.mock("@checkin/local-inventory", () => ({ getPrisma: () => mockClient }));
jest.mock("@checkin/receipt", () => ({ getPrisma: () => mockClient }));

import { STATUS_COLUMNS, statusValuesCheck } from "../statusValuesCheck";

const ENV_VARS = STATUS_COLUMNS.flatMap((d) => (d.envVar ? [d.envVar] : []));

beforeEach(() => {
    mockGroupBy.mockReset().mockResolvedValue([]);
    prisma.bulkSendItem.groupBy = mockGroupBy;
    for (const v of ENV_VARS) process.env[v] = "postgres://test";
});

afterAll(() => {
    for (const v of ENV_VARS) delete process.env[v];
});

describe("STATUS_COLUMNS", () => {
    it("covers the 17 status columns", () => {
        expect(STATUS_COLUMNS.flatMap((d) => d.columns.map((c) => c.model))).toHaveLength(17);
    });
});

describe("Status values outside the allowed set", () => {
    it("is green at 0 when every column is clean, asking for values outside each allowed list", async () => {
        expect(await statusValuesCheck()).toEqual({
            id: "status-values-outside-allowed",
            label: "Status values outside the allowed set",
            ok: true,
            detail: "0 in all 17 columns.",
        });
        expect(mockGroupBy).toHaveBeenCalledTimes(17);
        expect(mockGroupBy).toHaveBeenCalledWith({
            by: ["status"],
            where: { status: { notIn: ["PENDING", "RESOLVED"] } },
            _count: { _all: true },
        });
    });

    it("is red naming each stray value and its count", async () => {
        mockGroupBy.mockImplementation(async ({ where }: { where: { status: { notIn: string[] } } }) =>
            where.status.notIn.includes("tracked") ? [{ status: "retired", _count: { _all: 3 } }] : [],
        );
        expect(await statusValuesCheck()).toMatchObject({ ok: false, detail: 'CapitalAsset: "retired" ×3.' });
    });

    it("names a column it cannot read", async () => {
        mockGroupBy.mockImplementation(async ({ where }: { where: { status: { notIn: string[] } } }) => {
            if (where.status.notIn.includes("held")) throw new Error("db down");
            return [];
        });
        expect(await statusValuesCheck()).toMatchObject({ ok: false, detail: "ReceiptMailItem: could not read it (db down)." });
    });

    it("names a database that is not configured", async () => {
        delete process.env.INCOME_DATABASE_URL;
        expect(await statusValuesCheck()).toMatchObject({ ok: false, detail: "income database: not configured." });
    });
});
