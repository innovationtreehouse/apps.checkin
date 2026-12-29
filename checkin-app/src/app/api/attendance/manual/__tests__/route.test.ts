/**
 * @jest-environment node
 *
 * POST /api/attendance/manual: a member's own hand-added visit is audited as a
 * manual_entry, scored 0 unless it overlaps a closed visit, which flags it.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import { visitSubject } from "@/lib/visit/scope";
import { twoDeepProbe } from "@/lib/supervisionHistory";
import * as emailOutbox from "@/lib/emailOutbox";
import { POST } from "@/app/api/attendance/manual/route";

jest.mock('@/lib/supervisionHistory', () => ({ correctionSpan: () => null, twoDeepProbe: jest.fn(async () => ({ after: async () => ({}) })) }));
jest.mock("@/lib/emailOutbox");
jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/visit/scope", () => ({ visitSubject: jest.fn() }));
jest.mock("@/lib/attendanceTransitions", () => ({ findAssociatedEventAt: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/household/archiveGuard", () => ({ lockLiveHouseholdsOf: jest.fn().mockResolvedValue(undefined) }));

const tx = {
    $executeRaw: jest.fn(),
    visit: { findMany: jest.fn(), create: jest.fn() },
    presenceEvent: { create: jest.fn() },
    auditLog: { create: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)) },
}));

const OWN_ID = 7;
const ARRIVED = "2026-07-20T14:00:00Z";
const DEPARTED = "2026-07-20T16:00:00Z";

const post = (departedAt = DEPARTED, arrivedAt = ARRIVED) => POST(new Request("http://localhost/api/attendance/manual", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ arrivedAt, departedAt }),
}) as unknown as NextRequest);

const auditedNewData = () => tx.auditLog.create.mock.calls[0][0].data.newData;

beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getServerSession).mockResolvedValue({ user: { id: OWN_ID } });
    jest.mocked(visitSubject).mockResolvedValue({ id: OWN_ID, isKeyholder: false });
    tx.visit.findMany.mockResolvedValue([]);
    tx.visit.create.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ id: 31, ...args.data }));
    tx.presenceEvent.create.mockResolvedValue({});
    tx.auditLog.create.mockResolvedValue({});
});

it("scores an entry that overlaps nothing closed as 0, not flagged", async () => {
    expect((await post()).status).toBe(201);
    expect(auditedNewData()).toMatchObject({ type: "manual_entry", significance: { score: 0, flagged: false } });
    expect(auditedNewData()).not.toHaveProperty("overlapsVisitIds");
});

it("only records on the audit row that an entry shows a youth short of two-deep: no email, nothing in the response", async () => {
    const shortAt = "2026-07-20T14:00:00.000Z";
    jest.mocked(twoDeepProbe).mockResolvedValueOnce({ after: async () => ({ twoDeepShortAt: shortAt }) });

    const res = await post();

    expect(res.status).toBe(201);
    expect(auditedNewData()).toMatchObject({ twoDeepShortAt: shortAt, significance: { score: 0, flagged: false } });
    for (const send of Object.values(emailOutbox).filter(jest.isMockFunction)) expect(send).not.toHaveBeenCalled();
    expect(JSON.stringify(await res.json())).not.toContain("twoDeep");
});

it.each([
    ["a departure before the arrival", "2026-07-20T13:00:00Z", "Departure time must be after arrival time"],
    ["a visit longer than 24 hours", "2026-07-21T14:00:01Z", "A visit cannot be longer than 24 hours."],
])("refuses %s with a 400 and records nothing", async (_case, departedAt, message) => {
    const res = await post(departedAt);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: message });
    expect(tx.visit.create).not.toHaveBeenCalled();
});

it.each([
    ["arrival", "2026-03-03T12:00:00Z", "2026-02-31T10:00:00Z", "Invalid arrival time"],
    ["departure", "2026-02-31T12:00:00Z", "2026-03-03T10:00:00Z", "Invalid departure time"],
])("refuses a visit whose %s is on a day the calendar lacks with a 400 and records nothing", async (_field, departedAt, arrivedAt, message) => {
    jest.useFakeTimers({ now: new Date("2026-12-01T00:00:00Z"), doNotFake: ["nextTick", "setImmediate"] });
    try {
        const res = await post(departedAt, arrivedAt);

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: message });
        expect(tx.visit.create).not.toHaveBeenCalled();
    } finally {
        jest.useRealTimers();
    }
});

it("flags an entry that overlaps a closed visit for the corrections review", async () => {
    tx.visit.findMany.mockResolvedValue([
        { id: 13, arrivedAt: new Date("2026-07-20T15:00:00Z"), departedAt: new Date("2026-07-20T17:00:00Z") },
    ]);

    expect((await post()).status).toBe(201);
    expect(auditedNewData()).toMatchObject({
        type: "manual_entry", significance: { score: 0, flagged: true }, overlapsVisitIds: [13],
    });
});

describe("the times it refuses or records", () => {
    const NOW = new Date("2026-07-20T18:00:00Z");
    const ahead = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
    beforeEach(() => { jest.useFakeTimers({ now: NOW, doNotFake: ["nextTick", "setImmediate"] }); });
    afterEach(() => { jest.useRealTimers(); });

    it.each([
        ["a missing arrival", "", "", "Arrival time is required"],
        ["a missing departure ahead of a bad arrival", "nope", "", "Departure time is required. If you are in the building now, badge at the kiosk."],
        ["a bad arrival ahead of a bad departure", "nope", "nope", "Invalid arrival time"],
        ["an arrival over five minutes ahead", ahead(6), ahead(7), "Arrival time cannot be in the future."],
        ["a departure over five minutes ahead", ARRIVED, ahead(6), "Departure time cannot be in the future."],
        ["two times inside the five minutes", ahead(1), ahead(4), "Departure time must be after arrival time"],
    ])("refuses %s", async (_case, arrivedAt, departedAt, message) => {
        const res = await post(departedAt, arrivedAt);

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: message });
        expect(tx.visit.create).not.toHaveBeenCalled();
    });

    it("answers whose visit it is before a bad time, and a missing time before that", async () => {
        jest.mocked(visitSubject).mockResolvedValue(null);

        expect((await post(DEPARTED, "nope")).status).toBe(403);
        expect((await post("", ARRIVED)).status).toBe(400);
    });

    it("stores a departure up to five minutes ahead as now", async () => {
        expect((await post(ahead(4))).status).toBe(201);
        expect(tx.visit.create.mock.calls[0][0].data).toMatchObject({ arrivedAt: new Date(ARRIVED), departedAt: NOW });
    });
});
