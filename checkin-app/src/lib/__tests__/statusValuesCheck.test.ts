/**
 * @jest-environment node
 */
import prisma from "@/lib/prisma";

import { STATUS_COLUMNS, statusValuesCheck } from "../statusValuesCheck";

const mockGroupBy = jest.fn();

beforeEach(() => {
    mockGroupBy.mockReset().mockResolvedValue([]);
    prisma.bulkSendItem.groupBy = mockGroupBy;
});

describe("STATUS_COLUMNS", () => {
    it("covers the 1 status column", () => {
        expect(STATUS_COLUMNS.flatMap((d) => d.columns.map((c) => c.model))).toHaveLength(1);
    });
});

describe("Status values outside the allowed set", () => {
    it("is green at 0 when every column is clean, asking for values outside each allowed list", async () => {
        expect(await statusValuesCheck()).toEqual({
            id: "status-values-outside-allowed",
            label: "Status values outside the allowed set",
            ok: true,
            detail: "0 in all 1 columns.",
        });
        expect(mockGroupBy).toHaveBeenCalledTimes(1);
        expect(mockGroupBy).toHaveBeenCalledWith({
            by: ["status"],
            where: { status: { notIn: ["queued", "sending", "sent", "failed", "skipped_denied", "skipped_not_member", "skipped_not_audience"] } },
            _count: { _all: true },
        });
    });

    it("is red naming each stray value and its count", async () => {
        mockGroupBy.mockResolvedValue([{ status: "stuck", _count: { _all: 3 } }]);
        expect(await statusValuesCheck()).toMatchObject({ ok: false, detail: 'BulkSendItem: "stuck" ×3.' });
    });

    it("names a column it cannot read", async () => {
        mockGroupBy.mockImplementation(async ({ where }: { where: { status: { notIn: string[] } } }) => {
            if (where.status.notIn.includes("queued")) throw new Error("db down");
            return [];
        });
        expect(await statusValuesCheck()).toMatchObject({ ok: false, detail: "BulkSendItem: could not read it (db down)." });
    });
});
