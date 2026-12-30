/**
 * @jest-environment node
 *
 * Self-correction of own visits and a household lead's correction
 * of a member's: PATCH edits times, DELETE tombstones. The
 * invariants under test: scope is the only gate (404 on out-of-scope/tombstoned
 * — no existence oracle), validity checks reject bad times, the write is
 * audited with type "self_correction" + significance, a significant change
 * emails the board, a delete never removes the row, an open visit is refused,
 * and every lock/where keys on the visit's PERSON (not the actor) so a lead's write serializes against the member's kiosk.
 *
 * Both verbs go through @/security/handler, so the registered policy is what
 * shapes the response: PATCH returns the `visit` envelope stripped to the
 * registry's their_own/led_households:personal grant, DELETE ships no model
 * data at all.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { OPEN_VISIT_REFUSAL } from "@/lib/visitTimes";
import { deliverOutbox, enqueueToList } from "@/lib/emailOutbox";
import { visitSubject } from "@/lib/visit/scope";
import { twoDeepProbe } from "@/lib/supervisionHistory";
import { correctCloseTime } from "@/lib/attendance/close";
import { lockFacility } from "@/lib/facilityLock";
import { logBackendError } from "@/lib/logger";
import { PATCH, DELETE } from "@/app/api/attendance/manual/[id]/route";

jest.mock('@/lib/supervisionHistory', () => ({ correctionSpan: () => null, twoDeepProbe: jest.fn(async () => ({ after: async () => ({}) })) }));
jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/verify-kiosk", () => ({
    getKioskPublicKeys: jest.fn().mockReturnValue([]),
    verifyKioskSignature: jest.fn().mockReturnValue({ ok: false }),
}));
jest.mock("@/lib/logger", () => ({
    ...jest.requireActual("@/lib/logger"),
    logBackendError: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("@/lib/emailOutbox", () => ({ enqueueToList: jest.fn().mockResolvedValue(7), deliverOutbox: jest.fn() }));
// Scope resolution is exercised in lib/visit/__tests__/scope.test.ts; here the
// default stands in for "self only", and the household-lead cases override it.
jest.mock("@/lib/visit/scope", () => ({ visitSubject: jest.fn() }));
jest.mock("@/lib/attendance/close", () => ({
    ...jest.requireActual("@/lib/attendance/close"),
    correctCloseTime: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@/lib/facilityLock", () => ({ lockFacility: jest.fn().mockResolvedValue(undefined) }));

const tx = {
    $executeRaw: jest.fn(),
    visit: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    facilityClose: { findFirst: jest.fn() },
    auditLog: { create: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        visit: { findUnique: jest.fn(), update: jest.fn() },
        // buildCallerContext reads the led-household roster (the route's only
        // ctxNeeds prefetch) to resolve led_households.
        person: { findUnique: jest.fn(), findMany: jest.fn() },
        $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
    },
}));

const mockSession = getServerSession as jest.Mock;
const visitFindUnique = prisma.visit.findUnique as jest.Mock;
const auditCreate = tx.auditLog.create;
const personFindUnique = prisma.person.findUnique as jest.Mock;
const personFindMany = prisma.person.findMany as jest.Mock;

const OWN_ID = 7;
const MEMBER_ID = 8; // a household member the actor leads
const HOUSEHOLD_ID = 2;
// Every column a real `visit.update` returns, tombstone fields included — the
// stripper only drops fields the row actually carries.
const baseVisit = {
    id: 42, personId: OWN_ID, deletedAt: null, deletedById: null, associatedEventId: null,
    arrivedAt: new Date("2026-07-20T14:00:00Z"), departedAt: new Date("2026-07-20T16:00:00Z"),
    arrivedVia: "WEB", departedVia: "WEB",
};

function req(method: string, body?: unknown): NextRequest {
    return new Request("http://localhost/api/attendance/manual/42", {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }) as unknown as NextRequest;
}
const ctx = { params: Promise.resolve({ id: "42" }) };

beforeEach(() => {
    jest.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: OWN_ID } });
    (visitSubject as jest.Mock).mockImplementation(async (actorId: number, subjectId: number) =>
        actorId === subjectId ? { id: subjectId, isKeyholder: false } : null);
    // Under the lock the route re-reads the row; unless a test races it, it is
    // the row the pre-check loaded.
    tx.visit.findFirst.mockImplementation(() => visitFindUnique.mock.results.at(-1)?.value);
    tx.visit.findMany.mockResolvedValue([]);
    tx.visit.update.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ ...baseVisit, ...args.data }));
    tx.visit.updateMany.mockResolvedValue({ count: 1 });
    tx.facilityClose.findFirst.mockResolvedValue(null);
    auditCreate.mockResolvedValue({});
    personFindUnique.mockResolvedValue({ isKeyholder: false });
    personFindMany.mockResolvedValue([]); // not a household lead unless a test says so
});

describe("PATCH /api/attendance/manual/[id]", () => {
    it("500s an unexpected fault with a single ErrorLog write", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        tx.visit.update.mockRejectedValue(new Error("db down"));
        const quiet = jest.spyOn(console, "error").mockImplementation(() => {});
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never);
        expect(res.status).toBe(500);
        expect(logBackendError).toHaveBeenCalledTimes(1);
        quiet.mockRestore();
    });

    it("401s an unauthenticated caller", async () => {
        mockSession.mockResolvedValue(null);
        const res = await PATCH(req("PATCH", { arrivedAt: new Date().toISOString() }), ctx as never);
        expect(res.status).toBe(401);
    });

    it("404s someone else's visit and a tombstoned visit alike", async () => {
        visitFindUnique.mockResolvedValueOnce({ ...baseVisit, personId: 99 });
        expect((await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never)).status).toBe(404);

        visitFindUnique.mockResolvedValueOnce({ ...baseVisit, deletedAt: new Date() });
        expect((await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never)).status).toBe(404);
        expect(tx.visit.update).not.toHaveBeenCalled();
    });

    it("400s a malformed JSON body instead of 500ing", async () => {
        const bad = new Request("http://localhost/api/attendance/manual/42", {
            method: "PATCH", headers: { "content-type": "application/json" }, body: "{oops",
        }) as unknown as NextRequest;
        expect((await PATCH(bad, ctx as never)).status).toBe(400);
    });

    it("404s when the visit is tombstoned between the pre-check and the lock", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        tx.visit.findFirst.mockResolvedValue(null); // a DELETE won the race
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never);
        expect(res.status).toBe(404);
        expect(tx.visit.update).not.toHaveBeenCalled();
        expect(auditCreate).not.toHaveBeenCalled();
    });

    it("re-validates against the row read under the lock, not the pre-lock snapshot", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        // A concurrent correction moved the arrival to 15:30 after the pre-check.
        tx.visit.findFirst.mockResolvedValue({ ...baseVisit, arrivedAt: new Date("2026-07-20T15:30:00Z") });
        const res = await PATCH(req("PATCH", { departedAt: "2026-07-20T15:00:00Z" }), ctx as never);
        expect(res.status).toBe(400);
        expect(tx.visit.update).not.toHaveBeenCalled();
    });

    it("scores and audits from the row read under the lock when it changed after the pre-check", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        // A concurrent kiosk correction restamped the arrival as a SCANNER read after the pre-check.
        const live = { ...baseVisit, arrivedAt: new Date("2026-07-20T14:30:00Z"), arrivedVia: "SCANNER" };
        tx.visit.findFirst.mockResolvedValue(live);
        // 60 min off the measured live arrival flags (180); 30 min off the pre-lock WEB one would not (30).
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T13:30:00Z" }), ctx as never);

        expect(res.status).toBe(200);
        const audit = auditCreate.mock.calls[0][0].data;
        expect(audit.oldData).toEqual({ id: 42, arrivedAt: live.arrivedAt, departedAt: live.departedAt, arrivedVia: "SCANNER", departedVia: "WEB" });
        expect(audit.newData.significance.flagged).toBe(true);
        expect(enqueueToList).toHaveBeenCalledTimes(1);
        expect(deliverOutbox).toHaveBeenCalledWith([7]);
    });

    it("refuses an open visit: only the kiosk or the 11 PM close ends one", async () => {
        visitFindUnique.mockResolvedValue({ ...baseVisit, departedAt: null, departedVia: null });
        const res = await PATCH(req("PATCH", { departedAt: "2026-07-20T17:00:00Z" }), ctx as never);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(OPEN_VISIT_REFUSAL);
        expect(tx.visit.update).not.toHaveBeenCalled();
        expect(auditCreate).not.toHaveBeenCalled();
    });

    it("rejects a departure before the arrival", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        const res = await PATCH(req("PATCH", { departedAt: "2026-07-20T13:00:00Z" }), ctx as never);
        expect(res.status).toBe(400);
    });

    it("rejects an arrival that makes the visit longer than a day, and changes nothing", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-19T15:00:00Z" }), ctx as never);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("A visit cannot be longer than 24 hours.");
        expect(tx.visit.update).not.toHaveBeenCalled();
        expect(auditCreate).not.toHaveBeenCalled();
    });

    it("asks for a reload when the visit was reopened after the pre-check, and changes nothing", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        tx.visit.findFirst.mockResolvedValue({ ...baseVisit, departedAt: null, departedVia: null });
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe("This visit changed while you were editing it. Reload and try again.");
        expect(tx.visit.update).not.toHaveBeenCalled();
        expect(auditCreate).not.toHaveBeenCalled();
    });

    it("applies a small edit unflagged: WEB sources, audit row, no board email", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never);

        expect(res.status).toBe(200);
        // A corrected arrival becomes a typed clock (arrivedVia TYPED). The
        // edit's own significance already read the pre-edit source, so this only
        // sets what the NEXT correction overwrites.
        expect(tx.visit.update).toHaveBeenCalledWith(expect.objectContaining({
            data: { arrivedAt: new Date("2026-07-20T14:05:00Z"), arrivedVia: "TYPED" },
        }));
        const audit = auditCreate.mock.calls[0][0].data;
        expect(audit).toMatchObject({
            action: "EDIT", tableName: "Visit", affectedEntityId: 42,
            actorId: OWN_ID, secondaryAffectedEntity: OWN_ID,
        });
        expect(audit.newData.type).toBe("self_correction");
        expect(audit.newData.significance.flagged).toBe(false);
        expect(enqueueToList).not.toHaveBeenCalled();
        expect(deliverOutbox).not.toHaveBeenCalled();
    });

    // A corrected arrival must be restamped to the current
    // typed-form source (TYPED), so a SECOND correction of the same time is
    // weighed as overwriting a self-report, not the original measurement.
    // The edit's own
    // significance was already computed from the pre-edit source above the update.
    it("restamps a corrected arrival's source to TYPED", async () => {
        const leadMarked = { ...baseVisit, arrivedVia: "LEAD_MARKED", departedVia: "LEAD_MARKED" };
        visitFindUnique.mockResolvedValue(leadMarked);
        // A real update returns the row's untouched columns as-is, not a static
        // fixture's default — the mock has to reflect that to catch a missed restamp.
        tx.visit.update.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ ...leadMarked, ...args.data }));
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never);

        expect(res.status).toBe(200);
        expect(tx.visit.update).toHaveBeenCalledWith(expect.objectContaining({
            data: { arrivedAt: new Date("2026-07-20T14:05:00Z"), arrivedVia: "TYPED" },
        }));
        const { visit } = await res.json();
        expect(visit.arrivedVia).toBe("TYPED");
    });

    it("still restamps departedVia to TYPED on a departure correction (an edited departure is a self-report)", async () => {
        visitFindUnique.mockResolvedValue({ ...baseVisit, arrivedVia: "LEAD_MARKED", departedVia: "LEAD_MARKED" });
        const res = await PATCH(req("PATCH", { departedAt: "2026-07-20T16:30:00Z" }), ctx as never);

        expect(res.status).toBe(200);
        expect(tx.visit.update).toHaveBeenCalledWith(expect.objectContaining({
            data: { departedAt: new Date("2026-07-20T16:30:00Z"), departedVia: "TYPED" },
        }));
    });

    it("leaves an arrival echoed back at minute precision untouched", async () => {
        visitFindUnique.mockResolvedValue({ ...baseVisit, arrivedAt: new Date("2026-07-20T14:00:45Z"), arrivedVia: "SCANNER" });
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:00:00Z", departedAt: "2026-07-20T16:30:00Z" }), ctx as never);

        expect(res.status).toBe(200);
        expect(tx.visit.update).toHaveBeenCalledWith(expect.objectContaining({
            data: { departedAt: new Date("2026-07-20T16:30:00Z"), departedVia: "TYPED" },
        }));
        expect(auditCreate.mock.calls[0][0].data.newData.arrivedAt).toEqual(new Date("2026-07-20T14:00:45Z"));
    });

    it("400s when every submitted time is unchanged", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:00:00Z", departedAt: "2026-07-20T16:00:00Z" }), ctx as never);

        expect(res.status).toBe(400);
        expect(tx.visit.update).not.toHaveBeenCalled();
    });

    it("flags a big move of a measured (SCANNER) arrival to the board", async () => {
        visitFindUnique.mockResolvedValue({ ...baseVisit, arrivedVia: "SCANNER", departedVia: "SCANNER" });
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T12:00:00Z" }), ctx as never);

        expect(res.status).toBe(200);
        expect(enqueueToList).toHaveBeenCalledTimes(1);
        expect(deliverOutbox).toHaveBeenCalledWith([7]);
    });

    it("escapes the actor's self-editable name in the board email", async () => {
        mockSession.mockResolvedValue({ user: { id: OWN_ID, name: '<a href="http://evil">Pay membership fee here</a>' } });
        visitFindUnique.mockResolvedValue({ ...baseVisit, arrivedVia: "SCANNER", departedVia: "SCANNER" });
        await PATCH(req("PATCH", { arrivedAt: "2026-07-20T12:00:00Z" }), ctx as never);

        const [db, list, key, values] = (enqueueToList as jest.Mock).mock.calls[0];
        expect(db).toBe(tx);
        expect(list).toBe("board");
        expect(key).toBe("attendance.selfCorrectionFlag");
        expect(values.actorName).toBe('<a href="http://evil">Pay membership fee here</a>');
    });

    it("never reopens a closed visit", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z", departedAt: "" }), ctx as never);
        expect(res.status).toBe(200); // absent departedAt = keep the existing one
        expect(tx.visit.update).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.not.objectContaining({ departedAt: expect.anything() }),
        }));
    });


    it("a closer correcting their own departure corrects the close they made, under the lock", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        const close = { id: 5, closedAt: baseVisit.departedAt };
        tx.facilityClose.findFirst.mockResolvedValue(close);

        const res = await PATCH(req("PATCH", { departedAt: "2026-07-20T15:00:00Z" }), ctx as never);

        expect(res.status).toBe(200);
        // Only the closer's own visit, corrected by the closer, finds the close.
        expect(tx.facilityClose.findFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: { closerVisitId: 42, closedById: OWN_ID },
        }));
        expect(correctCloseTime).toHaveBeenCalledWith(tx, close, OWN_ID, new Date("2026-07-20T15:00:00Z"));
    });

    it("takes the facility lock after the person lock and before writing the closer's visit", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        tx.facilityClose.findFirst.mockResolvedValue({ id: 5, closedAt: baseVisit.departedAt });

        expect((await PATCH(req("PATCH", { departedAt: "2026-07-20T15:00:00Z" }), ctx as never)).status).toBe(200);

        const [personLock] = tx.$executeRaw.mock.invocationCallOrder;
        const [facility] = jest.mocked(lockFacility).mock.invocationCallOrder;
        const [visitWrite] = tx.visit.update.mock.invocationCallOrder;
        expect(personLock).toBeLessThan(facility);
        expect(facility).toBeLessThan(visitWrite);
    });

    it("an edit of a visit that closed nothing takes no facility lock", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        expect((await PATCH(req("PATCH", { departedAt: "2026-07-20T15:00:00Z" }), ctx as never)).status).toBe(200);
        expect(lockFacility).not.toHaveBeenCalled();
    });

    it("an arrival-only edit never corrects a close", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:30:00Z" }), ctx as never);
        expect(tx.facilityClose.findFirst).not.toHaveBeenCalled();
        expect(correctCloseTime).not.toHaveBeenCalled();
        expect(lockFacility).not.toHaveBeenCalled();
    });

});

describe("DELETE /api/attendance/manual/[id]", () => {
    it("500s an unexpected fault with a single ErrorLog write", async () => {
        visitFindUnique.mockResolvedValue({ ...baseVisit });
        tx.visit.updateMany.mockRejectedValue(new Error("db down"));
        const quiet = jest.spyOn(console, "error").mockImplementation(() => {});
        const res = await DELETE(req("DELETE"), ctx as never);
        expect(res.status).toBe(500);
        expect(logBackendError).toHaveBeenCalledTimes(1);
        quiet.mockRestore();
    });

    it("tombstones (update, never delete) and always flags to the board", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        const res = await DELETE(req("DELETE"), ctx as never);

        expect(res.status).toBe(200);
        // No bag: a tombstone ships no model data (registry `envelope: null`).
        expect(await res.json()).toEqual({});
        // Ownership + liveness are re-asserted inside the lock, not just before it.
        expect(tx.visit.updateMany).toHaveBeenCalledWith({
            where: { id: 42, personId: OWN_ID, deletedAt: null },
            data: expect.objectContaining({ deletedAt: expect.any(Date), deletedById: OWN_ID }),
        });
        expect(tx.visit.update).not.toHaveBeenCalled(); // never a row removal
        const audit = auditCreate.mock.calls[0][0].data;
        expect(audit).toMatchObject({ action: "DELETE", tableName: "Visit", affectedEntityId: 42 });
        expect(audit.newData.significance.flagged).toBe(true);
        expect(enqueueToList).toHaveBeenCalledTimes(1);
        expect(deliverOutbox).toHaveBeenCalledWith([7]);
    });

    it("scores and audits from the row read under the lock when it changed after the pre-check", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        const live = { ...baseVisit, departedAt: new Date("2026-07-20T17:00:00Z"), departedVia: "SCANNER" };
        tx.visit.findFirst.mockResolvedValue(live);
        const res = await DELETE(req("DELETE"), ctx as never);

        expect(res.status).toBe(200);
        const audit = auditCreate.mock.calls[0][0].data;
        expect(audit.oldData).toEqual({ arrivedAt: live.arrivedAt, departedAt: live.departedAt, arrivedVia: "WEB", departedVia: "SCANNER" });
        // 180 live minutes × SCANNER weight 3, not the pre-lock 120 × WEB weight 1.
        expect(audit.newData.significance).toEqual({ score: 540, flagged: true });
    });

    it("404s when the visit is tombstoned between the pre-check and the lock", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        tx.visit.findFirst.mockResolvedValue(null);
        const res = await DELETE(req("DELETE"), ctx as never);
        expect(res.status).toBe(404);
        expect(tx.visit.updateMany).not.toHaveBeenCalled();
        expect(auditCreate).not.toHaveBeenCalled();
    });

    it("refuses an open visit: only the kiosk or the 11 PM close ends one", async () => {
        visitFindUnique.mockResolvedValue({ ...baseVisit, departedAt: null, departedVia: null });
        const res = await DELETE(req("DELETE"), ctx as never);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(OPEN_VISIT_REFUSAL);
        expect(tx.visit.updateMany).not.toHaveBeenCalled();
        expect(auditCreate).not.toHaveBeenCalled();
    });

    it("404s a double delete (already tombstoned)", async () => {
        visitFindUnique.mockResolvedValue({ ...baseVisit, deletedAt: new Date() });
        const res = await DELETE(req("DELETE"), ctx as never);
        expect(res.status).toBe(404);
        expect(tx.visit.updateMany).not.toHaveBeenCalled();
    });

    it("404s a delete that races another delete (nothing matched under the lock)", async () => {
        visitFindUnique.mockResolvedValue(baseVisit);
        tx.visit.updateMany.mockResolvedValue({ count: 0 });
        const res = await DELETE(req("DELETE"), ctx as never);
        expect(res.status).toBe(404);
        expect(auditCreate).not.toHaveBeenCalled();
        expect(enqueueToList).not.toHaveBeenCalled();
        expect(deliverOutbox).not.toHaveBeenCalled();
    });
});

describe("a correction that leaves a youth short of two-deep", () => {
    const shortAt = "2026-07-20T14:00:00.000Z";
    beforeEach(() => {
        jest.mocked(twoDeepProbe).mockResolvedValueOnce({ after: async () => ({ twoDeepShortAt: shortAt }) });
        visitFindUnique.mockResolvedValue(baseVisit);
    });

    it("only records the shortfall on a small edit's audit row: no email, nothing in the response", async () => {
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never);

        expect(res.status).toBe(200);
        expect(auditCreate.mock.calls[0][0].data.newData.twoDeepShortAt).toBe(shortAt);
        expect(enqueueToList).not.toHaveBeenCalled();
        expect(deliverOutbox).not.toHaveBeenCalled();
        expect(JSON.stringify(await res.json())).not.toContain("twoDeep");
    });

    it("only records the shortfall on a removal's audit row: the board gets the usual removal email and no other", async () => {
        const res = await DELETE(req("DELETE"), ctx as never);

        expect(res.status).toBe(200);
        expect(auditCreate.mock.calls[0][0].data.newData.twoDeepShortAt).toBe(shortAt);
        expect(enqueueToList).toHaveBeenCalledTimes(1);
        const [, , template, values] = jest.mocked(enqueueToList).mock.calls[0];
        expect(template).toBe("attendance.selfCorrectionFlag");
        expect(Object.keys(values).sort()).toEqual(["actorName", "change", "detail", "scope", "score", "verb", "visitId", "whose"]);
        expect(await res.json()).toEqual({});
    });
});

// A household lead corrects a member's visit on the same terms as their
// own — the lead is the responsible adult, and a minor cannot self-serve at all.
describe("household-lead correction of a member's visit", () => {
    const memberVisit = { ...baseVisit, personId: MEMBER_ID };

    // The lead leads MEMBER_ID's household; anyone else is still out of scope.
    const leadScope = async (actorId: number, subjectId: number) =>
        actorId === subjectId || (actorId === OWN_ID && subjectId === MEMBER_ID)
            ? { id: subjectId, isKeyholder: false } : null;

    beforeEach(() => {
        (visitSubject as jest.Mock).mockImplementation(leadScope);
        // buildCallerContext resolves the led_households roster from the DB via
        // householdLeadship (person.findUnique) — the SAME predicate the write
        // authz uses — so the default actor here is a genuine lead. Individual
        // tests override this to model a sysadmin, a non-lead, etc.
        personFindUnique.mockResolvedValue({ isKeyholder: false, householdId: HOUSEHOLD_ID, isHouseholdLead: true, isSysadmin: false });
        visitFindUnique.mockResolvedValue(memberVisit);
        // The row written back is the MEMBER's. Leaving the default (personId =
        // OWN_ID) let their_own resolve on it, which masks what led_households
        // does or doesn't grant — the whole point of this block.
        tx.visit.update.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ ...memberVisit, ...args.data }));
    });

    it("edits a member's visit, locking and matching on the MEMBER, auditing the actor", async () => {
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never);

        expect(res.status).toBe(200);
        // The one-open-visit invariant is per person, so the lock and the
        // under-lock re-check key on the visit's person, not the lead.
        expect(tx.$executeRaw).toHaveBeenCalledWith(expect.anything(), MEMBER_ID);
        expect(tx.visit.findFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 42, personId: MEMBER_ID, deletedAt: null },
        }));
        const audit = auditCreate.mock.calls[0][0].data;
        expect(audit).toMatchObject({ actorId: OWN_ID, secondaryAffectedEntity: MEMBER_ID });
    });

    it("weights a proxy edit double — a nudge that is noise on your own record flags here", async () => {
        // 50 min on a WEB (weight 1) arrival: 50 alone is under the 90 threshold,
        // 100 by proxy is over it.
        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:50:00Z" }), ctx as never);
        expect(res.status).toBe(200);
        expect((enqueueToList as jest.Mock).mock.calls[0][3]).toMatchObject({ scope: "household", change: "edit" });
    });

    it("tombstones a member's visit, stamping the LEAD as the deleter", async () => {
        const res = await DELETE(req("DELETE"), ctx as never);

        expect(res.status).toBe(200);
        expect(tx.visit.updateMany).toHaveBeenCalledWith({
            where: { id: 42, personId: MEMBER_ID, deletedAt: null },
            data: expect.objectContaining({ deletedById: OWN_ID }),
        });
        expect(auditCreate.mock.calls[0][0].data).toMatchObject({
            actorId: OWN_ID, secondaryAffectedEntity: MEMBER_ID,
        });
    });

    // Pins the registry↔route seam. Both edges matter: the
    // times must SURVIVE (led_households:personal is granted and resolving) and
    // the 'internal' tombstone columns must be GONE. The session carries no
    // householdLead claim — the roster resolves from the DB (householdLeadship),
    // so the view does not depend on the session claim.
    it("strips the internal tombstone columns while keeping the times the lead may see", async () => {
        personFindMany.mockResolvedValue([{ id: OWN_ID }, { id: MEMBER_ID }]);

        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never);
        expect(res.status).toBe(200);
        const { visit } = await res.json();

        expect(visit.arrivedAt).toBe("2026-07-20T14:05:00.000Z");
        expect(visit.departedAt).toBe(baseVisit.departedAt.toISOString());
        for (const internal of ["deletedAt", "deletedById"]) {
            expect(visit).not.toHaveProperty(internal);
        }
    });

    // A sysadmin has no lead rights in their own household: the write may land,
    // but led_households does not resolve, so the times stay stripped.
    it("strips the times for a sysadmin who is not a household lead", async () => {
        personFindUnique.mockResolvedValue({ isKeyholder: false, householdId: HOUSEHOLD_ID, isHouseholdLead: false, isSysadmin: true });

        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never);
        expect(res.status).toBe(200);
        const { visit } = await res.json();

        expect(visit).not.toHaveProperty("arrivedAt");
        expect(visit).not.toHaveProperty("departedAt");
        expect(visit.personId).toBe(MEMBER_ID);
    });

    // The empty-set invariant: led_households is gated on the DB lead flag, so a
    // caller the DB does not credit as a lead gets the empty roster and the times
    // must NOT ship, even where some other signal let the write through.
    it("strips the times when the DB does not credit the caller as a lead", async () => {
        personFindUnique.mockResolvedValue({ isKeyholder: false, householdId: HOUSEHOLD_ID, isHouseholdLead: false, isSysadmin: false });

        const res = await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never);
        expect(res.status).toBe(200);
        const { visit } = await res.json();

        expect(visit).not.toHaveProperty("arrivedAt");
        expect(visit).not.toHaveProperty("departedAt");
        expect(visit.personId).toBe(MEMBER_ID); // public tier still rides through
    });

    it("404s a visit belonging to someone outside the lead's household", async () => {
        visitFindUnique.mockResolvedValue({ ...baseVisit, personId: 99 });
        expect((await PATCH(req("PATCH", { arrivedAt: "2026-07-20T14:05:00Z" }), ctx as never)).status).toBe(404);
        expect((await DELETE(req("DELETE"), ctx as never)).status).toBe(404);
        expect(tx.visit.update).not.toHaveBeenCalled();
        expect(tx.visit.updateMany).not.toHaveBeenCalled();
    });
});
