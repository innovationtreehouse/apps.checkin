/** @jest-environment node */
import type { Delivery } from "@/lib/emailTransport";

type Row = Record<string, unknown> & { id: number };
type Where = Record<string, unknown>;

const isDate = (v: unknown): v is Date => v instanceof Date;
const same = (a: unknown, b: unknown) => (isDate(a) && isDate(b) ? a.getTime() === b.getTime() : a === b);

function matches(row: Row, where: Where): boolean {
    return Object.entries(where).every(([key, cond]) => {
        if (key === "AND") return (cond as Where[]).every((w) => matches(row, w));
        if (key === "OR") return (cond as Where[]).some((w) => matches(row, w));
        const value = row[key];
        if (cond !== null && typeof cond === "object" && !isDate(cond)) {
            const c = cond as { in?: unknown[]; lt?: Date; lte?: Date; gt?: Date; gte?: Date };
            if (c.in) return c.in.some((x) => same(x, value));
            return isDate(value)
                && (!c.lt || value < c.lt) && (!c.lte || value <= c.lte)
                && (!c.gt || value > c.gt) && (!c.gte || value >= c.gte);
        }
        return same(value, cond);
    });
}

let outboxRows: Row[] = [];
let auditRows: Row[] = [];
const outbox = {
    create: jest.fn(async ({ data }: { data: Where }) => {
        const row: Row = {
            id: outboxRows.length + 1, list: null, status: "PENDING", attempts: 0, claimedAt: null, firstFailedAt: null, failureReason: null,
            autoRetryBy: null, dismissedAt: null, createdAt: new Date(), headers: null, ...data,
        };
        outboxRows.push(row);
        return { id: row.id };
    }),
    createMany: jest.fn(async ({ data }: { data: Where[] }) => {
        for (const d of data) if (!outboxRows.some((r) => r.idempotencyKey === d.idempotencyKey)) await outbox.create({ data: d });
        return { count: 1 };
    }),
    update: jest.fn(async ({ where, data }: { where: Where; data: Where }) => {
        const row = outboxRows.find((r) => matches(r, where))!;
        Object.assign(row, data);
        return row;
    }),
    updateMany: jest.fn(async ({ where, data }: { where: Where; data: Where }) => {
        const hit = outboxRows.filter((r) => matches(r, where));
        for (const r of hit) {
            for (const [k, v] of Object.entries(data)) {
                r[k] = v !== null && typeof v === "object" && "increment" in v ? (r[k] as number) + (v as { increment: number }).increment : v;
            }
        }
        return { count: hit.length };
    }),
    findMany: jest.fn(async ({ where }: { where: Where }) => outboxRows.filter((r) => matches(r, where))),
    findUnique: jest.fn(async ({ where }: { where: Where }) => outboxRows.find((r) => matches(r, where)) ?? null),
    findUniqueOrThrow: jest.fn(async ({ where }: { where: Where }) => outboxRows.find((r) => matches(r, where))!),
};

const mockPrisma = {
    emailOutbox: outbox,
    emailTemplate: { findUnique: jest.fn(async () => null) },
    boardSettings: { findUnique: jest.fn(async () => ({ boardEmailAddress: "board@example.org", boardEmailBouncedAt: null })) },
    auditLog: { findMany: jest.fn(async ({ where }: { where: Where }) => auditRows.filter((r) => matches(r, where))) },
    visit: {
        findMany: jest.fn(async () => [
            { id: 11, arrivedAt: new Date("2027-11-06T22:10:00Z"), personId: 1 },
            { id: 12, arrivedAt: new Date("2027-11-07T22:10:00Z"), personId: 2 },
            { id: 13, arrivedAt: new Date("2027-11-08T22:10:00Z"), personId: 4 },
        ]),
    },
    person: {
        findMany: jest.fn(async () => [
            { id: 1, name: "Alex Rivera" }, { id: 2, name: "Kim Keyholder" }, { id: 3, name: "Sam Lee" }, { id: 4, name: "Youth Four" }, { id: 5, name: "Board Fixer" },
        ]),
    },
};

jest.mock("@/lib/prisma", () => ({ __esModule: true, get default() { return mockPrisma; } }));
jest.mock("@/lib/appSettings", () => ({ resolveDisplayTimezone: jest.fn(async () => "America/Chicago") }));
const mockDeliver = jest.fn<Promise<Delivery>, unknown[]>();
jest.mock("@/lib/emailTransport", () => ({ deliverEmail: (...args: unknown[]) => mockDeliver(...args) }));

import { NOTHING_TO_REPORT, sendBoardMonthlyReport } from "@/lib/attendance/boardMonthlyReport";
import { SHORT_ARRIVAL_TABLE, SHORT_DEPARTURE_TABLE } from "@/lib/attendance/scan";
import { FAILED_STEP, outboxStuckItems } from "@/lib/emailOutbox";

/** Midday on the org's 1st of December and of January. */
const DEC_1 = new Date("2027-12-01T18:00:00Z");
const JAN_1 = new Date("2028-01-01T18:00:00Z");
/** Inside November in Chicago. */
const IN_NOV = new Date("2027-11-20T18:00:00Z");

/** One of each kind, written in November. */
function novemberEvents() {
    let id = 0;
    const audit = (tableName: string, fields: Where) => ({ id: ++id, timestamp: IN_NOV, actorId: 0, affectedEntityId: 0, secondaryAffectedEntity: null, oldData: null, newData: null, tableName, ...fields });
    auditRows = [
        // A visit the sweep departed as two segments is one line.
        audit("FacilityClose", { oldData: { visitId: 11 }, newData: { visitId: 11, via: "NIGHTLY_SWEEP" } }),
        audit("FacilityClose", { oldData: { visitId: 11 }, newData: { visitId: 21, via: "NIGHTLY_SWEEP" } }),
        audit("FacilityClose", { oldData: { visitId: 99 }, newData: { visitId: 99, via: "KIOSK" } }),
        audit("SYSTEM_NOTIFY", { newData: { message: "Auto-closed", keyholderVisitIds: [12] } }),
        audit(SHORT_DEPARTURE_TABLE, { actorId: 3, affectedEntityId: 30, secondaryAffectedEntity: 3, newData: { uncoveredYouthVisitIds: [13], supervisorsRemaining: 1 } }),
        // Each is listed at its own scan time, in the month its row was written.
        audit(SHORT_ARRIVAL_TABLE, { actorId: 4, affectedEntityId: 13, secondaryAffectedEntity: 4, newData: { arrivedAt: "2027-11-09T23:05:00.000Z" } }),
        audit(SHORT_DEPARTURE_TABLE, { actorId: 1, affectedEntityId: 31, secondaryAffectedEntity: 1, newData: { replayed: true, departedAt: "2027-11-01T00:45:00.000Z" } }),
        audit("Visit", { actorId: 5, affectedEntityId: 13, newData: { type: "staff_removal", twoDeepShortAt: "2027-11-08T23:00:00.000Z" } }),
        audit("Visit", { actorId: 5, affectedEntityId: 12, newData: { type: "staff_removal" } }),
    ];
}

const sentItems = () => (mockDeliver.mock.calls as unknown[][]).map((c) => c[2] as string);

beforeEach(() => {
    outboxRows = [];
    auditRows = [];
    mockDeliver.mockReset();
    mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_1" });
});

it("lists each kind once in the month it happened and not in the next", async () => {
    novemberEvents();

    expect(await sendBoardMonthlyReport(DEC_1)).toEqual({ month: "2027-11" });
    expect(await sendBoardMonthlyReport(JAN_1)).toEqual({ month: "2027-12" });

    const [november, december] = sentItems();
    expect(mockDeliver.mock.calls[0][0]).toBe("board@example.org");
    expect(november.match(/Closed by the nightly run: Alex Rivera/g)).toHaveLength(1);
    expect(november.match(/Keyholder still checked in at close: Kim Keyholder/g)).toHaveLength(1);
    expect(november.match(/Left a youth without two-deep cover: Sam Lee/g)).toHaveLength(1);
    expect(november.match(/A youth arrived while the room was short of two-deep: Nov 9, 2027, 5:05\sPM/g)).toHaveLength(1);
    expect(november.match(/Left a youth without two-deep cover: Alex Rivera checked out Oct 31, 2027, 7:45\sPM, while the kiosk was offline/g)).toHaveLength(1);
    expect(november.match(/while the kiosk was offline/g)).toHaveLength(1);
    // Named only by the correction to their visit.
    expect(november.match(/Youth Four/g)).toHaveLength(1);
    expect(november.match(/A correction showed the room short of two-deep at .*Board Fixer corrected Youth Four/g)).toHaveLength(1);
    expect(november).not.toContain(NOTHING_TO_REPORT);
    expect(december).toContain(NOTHING_TO_REPORT);
    expect(december).not.toContain("Alex Rivera");
});

it("sends nothing for December 2026, before its facts were recorded, and starts with January 2027", async () => {
    expect(await sendBoardMonthlyReport(new Date("2027-01-01T18:00:00Z"))).toBeNull();
    expect(await sendBoardMonthlyReport(new Date("2027-02-01T18:00:00Z"))).toEqual({ month: "2027-01" });
    expect(mockDeliver).toHaveBeenCalledTimes(1);
});

it("sends one line saying nothing happened for an empty month", async () => {
    await sendBoardMonthlyReport(DEC_1);

    expect(sentItems()).toEqual([expect.stringContaining(NOTHING_TO_REPORT)]);
});

it("catches up on a later night when no run wrote the report on the 1st, and sends nothing more that month", async () => {
    novemberEvents();

    expect(await sendBoardMonthlyReport(new Date("2027-12-03T18:00:00Z"))).toEqual({ month: "2027-11" });
    expect(await sendBoardMonthlyReport(new Date("2027-12-04T18:00:00Z"))).toBeNull();

    expect(mockDeliver).toHaveBeenCalledTimes(1);
    expect(sentItems()[0]).toContain("Closed by the nightly run: Alex Rivera");
});

it("sends once however often the nightly job reruns that day", async () => {
    await sendBoardMonthlyReport(DEC_1);
    await sendBoardMonthlyReport(new Date("2027-12-01T22:00:00Z"));

    expect(mockDeliver).toHaveBeenCalledTimes(1);
    expect(outboxRows).toHaveLength(1);
});

it("leaves a failed send a stuck item on the Problems list, not resent by a rerun", async () => {
    mockDeliver.mockResolvedValue({ outcome: "failed", reason: "Resend is down" });

    await sendBoardMonthlyReport(DEC_1);
    await sendBoardMonthlyReport(DEC_1);

    expect(mockDeliver).toHaveBeenCalledTimes(1);
    expect(await outboxStuckItems()).toEqual([expect.objectContaining({
        step: FAILED_STEP,
        detail: expect.stringContaining("Monthly supervision report to the"),
    })]);
});
