/**
 * The track engine against a test-only machine over OrgMembershipProcess and an
 * in-memory table that derives the status from a few track columns. No database:
 * the fake client stands in for a transaction, rolls its rows back when the
 * transaction throws, and records the calls the engine makes in order.
 */
import * as lifecycle from "@checkin/lifecycle";
import type { OrgMembershipProcessStatus } from "@/generated/prisma/client";
import { systemActor } from "@/lib/auditActor";
import type { Equal, Expect } from "..";
import { matchesWhere } from "../admission";
import { defineTrackMachine, type TrackApplyOptions } from "../machine";

type Status = OrgMembershipProcessStatus;
type Row = {
    id: number;
    status: Status;
    derivedStatus: Status;
    stageEnteredAt: Date | null;
    submittedAt: Date | null;
    paidAt: Date | null;
    blockedAt: Date | null;
    refundOwedAt: Date | null;
    archivedAt: Date | null;
    certificationNote: string | null;
};

/** The test machine's derivation: a few of the real arms, in the real order. */
function derive(row: Row): Status {
    if (row.archivedAt) return "ARCHIVED";
    if (row.refundOwedAt) return "PENDING_REFUND";
    if (row.blockedAt) return "BLOCKED";
    if (!row.submittedAt) return "INTAKE";
    if (row.paidAt) return "ACTIVE";
    return "PENDING_PAYMENT";
}

const entered: { state: string; id: number }[] = [];
let failHook = false;
const log: string[] = [];

const TRACK = defineTrackMachine({
    model: "OrgMembershipProcess",
    derived: "derivedStatus",
    legacy: { column: "status", keeps: ["PENDING_REFUND"] },
    stamp: "stageEnteredAt",
    states: [
        "INTAKE",
        "PENDING_EXTERNAL_ACTION",
        "PENDING_BG_REVIEW",
        "PENDING_PAYMENT",
        "PENDING_BG_CLEARANCE",
        "ACTIVE",
        "BLOCKED",
        "PENDING_RENEWAL",
        "RENEWAL_PENDING_BG",
        "ARCHIVED",
        "PENDING_REFUND",
    ],
    columns: ["submittedAt", "paidAt", "blockedAt", "refundOwedAt", "archivedAt"],
    events: {
        submit: { from: ["INTAKE"], actor: "family", writes: ["submittedAt"] },
        pay: { from: ["PENDING_PAYMENT", "BLOCKED"], actor: "system", writes: ["paidAt"] },
        block: { from: ["PENDING_PAYMENT", "BLOCKED"], actor: "board", writes: ["blockedAt"] },
        denyPaid: { from: ["BLOCKED", "PENDING_PAYMENT"], actor: "board", writes: ["refundOwedAt"] },
        close: { from: ["INTAKE", "PENDING_PAYMENT", "BLOCKED", "PENDING_REFUND"], actor: "board", writes: ["archivedAt", "refundOwedAt"] },
    },
    onEnter: {
        ACTIVE: async (_tx, row) => {
            log.push("hook");
            if (failHook) throw new Error("hook failed");
            entered.push({ state: "ACTIVE", id: row.id });
        },
        BLOCKED: async (_tx, row) => {
            log.push("hook");
            entered.push({ state: "BLOCKED", id: row.id });
        },
    },
});

type Opts = TrackApplyOptions<"OrgMembershipProcess", (typeof TRACK.columns)[number], "derivedStatus" | "status" | "stageEnteredAt">;
type Assignable<A, B> = [A] extends [B] ? true : false;
export type _EventsInferred = Expect<Equal<keyof typeof TRACK.events, "submit" | "pay" | "block" | "denyPaid" | "close">>;
export type _DataTakesTrackColumns = Expect<Equal<Assignable<{ paidAt: Date }, Opts["data"]>, true>>;
export type _DataRefusesOtherColumns = Expect<Equal<Assignable<{ certificationNote: string }, Opts["data"]>, false>>;
type With = NonNullable<Opts["with"]>;
export type _WithRefusesEngineColumns = Expect<
    Equal<[Assignable<{ status: "ACTIVE" }, With>, Assignable<{ stageEnteredAt: Date }, With>, Assignable<{ paidAt: Date }, With>], [false, false, false]>
>;
export type _WithTakesOtherColumns = Expect<Equal<Assignable<{ certificationNote: string }, With>, true>>;

const actor = systemActor("system:dev-seed");
const EARLIER = new Date("2026-01-01T00:00:00Z");
const NOW = new Date("2026-03-01T00:00:00Z");

function processRow(extra: Partial<Row> = {}): Row {
    const row: Row = {
        id: 11,
        status: "PENDING_PAYMENT",
        derivedStatus: "PENDING_PAYMENT",
        stageEnteredAt: EARLIER,
        submittedAt: EARLIER,
        paidAt: null,
        blockedAt: null,
        refundOwedAt: null,
        archivedAt: null,
        certificationNote: null,
        ...extra,
    };
    return { ...row, derivedStatus: derive(row) };
}

function pick(row: Row, select: Record<string, true>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(row).filter(([column]) => select[column]));
}

/** An in-memory OrgMembershipProcess table whose derivedStatus follows every write, as the generated column does. */
function fakeDb(rows: Row[]) {
    const audit: Record<string, unknown>[] = [];
    const write = (where: object, data: Partial<Row>) => {
        const hit = rows.filter((r) => matchesWhere(r, where));
        for (const r of hit) Object.assign(r, data, { derivedStatus: derive({ ...r, ...data }) });
        return hit;
    };
    const tx = {
        $queryRawUnsafe: async (sql: string, ...values: unknown[]) => {
            log.push(`${sql} ${JSON.stringify(values)}`);
            return [];
        },
        orgMembershipProcess: {
            findUnique: async ({ where, select }: { where: object; select: Record<string, true> }) => {
                log.push("findUnique");
                const row = rows.find((r) => matchesWhere(r, where));
                return row ? pick(row, select) : null;
            },
            findFirst: async ({ where }: { where: object }) => {
                const row = rows.find((r) => matchesWhere(r, where));
                return row ? { ...row } : null;
            },
            updateManyAndReturn: async ({ where, data, select }: { where: object; data: Partial<Row>; select: Record<string, true> }) => {
                log.push(`updateManyAndReturn ${Object.keys(data).join(",")}`);
                return write(where, data).map((r) => pick(r, select));
            },
            updateMany: async ({ where, data }: { where: object; data: Partial<Row> }) => {
                log.push(`updateMany ${Object.keys(data).join(",")}`);
                return { count: write(where, data).length };
            },
        },
        auditLog: {
            create: async ({ data }: { data: Record<string, unknown> }) => {
                log.push("audit");
                audit.push(data);
                return data;
            },
        },
        $transaction: async <T>(fn: (inner: unknown) => Promise<T>) => {
            const saved = rows.map((r) => ({ ...r }));
            const audited = audit.length;
            try {
                return await fn(tx);
            } catch (err) {
                rows.splice(0, rows.length, ...saved);
                audit.length = audited;
                throw err;
            }
        },
    };
    return { db: tx, rows, audit };
}

const KEY = { id: 11 };

beforeEach(() => {
    entered.length = 0;
    log.length = 0;
    failHook = false;
});

describe("applyTrack", () => {
    it("on a status change, writes the columns, stamps, writes the stored status, audits and runs the hook", async () => {
        const { db, rows, audit } = fakeDb([processRow()]);

        const result = await lifecycle.applyTrack(db, TRACK, KEY, "pay", { data: { paidAt: NOW }, at: NOW, actor, reason: "paid", audit: { orderId: "9" } });

        expect(result).toEqual({ applied: true, moved: true, from: "PENDING_PAYMENT", to: "ACTIVE" });
        expect(rows[0]).toMatchObject({ paidAt: NOW, derivedStatus: "ACTIVE", status: "ACTIVE", stageEnteredAt: NOW });
        expect(audit).toEqual([
            {
                ...actor,
                action: "EDIT",
                tableName: "OrgMembershipProcess",
                affectedEntityId: 11,
                secondaryAffectedEntity: null,
                oldData: { status: "PENDING_PAYMENT" },
                newData: { orderId: "9", status: "ACTIVE", reason: "paid" },
            },
        ]);
        expect(entered).toEqual([{ state: "ACTIVE", id: 11 }]);
    });

    it("on a same-state event, writes the columns and the audit row, but neither stamps nor runs the hook", async () => {
        const { db, rows, audit } = fakeDb([processRow({ blockedAt: EARLIER, status: "PENDING_PAYMENT" })]);

        const result = await lifecycle.applyTrack(db, TRACK, KEY, "pay", {
            data: { paidAt: NOW },
            with: { certificationNote: "while blocked" },
            at: NOW,
            actor,
            reason: "paid while blocked",
            audit: { blockingReviewIds: [5, 6] },
        });

        expect(result).toEqual({ applied: true, moved: false, from: "BLOCKED", to: "BLOCKED" });
        expect(rows[0]).toMatchObject({ paidAt: NOW, certificationNote: "while blocked", derivedStatus: "BLOCKED", status: "PENDING_PAYMENT", stageEnteredAt: EARLIER });
        expect(audit).toEqual([
            expect.objectContaining({
                oldData: { status: "BLOCKED" },
                newData: { blockingReviewIds: [5, 6], status: "BLOCKED", reason: "paid while blocked" },
            }),
        ]);
        expect(entered).toEqual([]);
    });

    it("leaves the stored status at its held step when the derived status is PENDING_REFUND, and writes it when it leaves", async () => {
        const { db, rows } = fakeDb([processRow({ paidAt: EARLIER, blockedAt: EARLIER, status: "PENDING_BG_CLEARANCE" })]);

        const owed = await lifecycle.applyTrack(db, TRACK, KEY, "denyPaid", { data: { refundOwedAt: NOW }, at: NOW, actor, reason: "denied" });
        expect(owed).toEqual({ applied: true, moved: true, from: "BLOCKED", to: "PENDING_REFUND" });
        expect(rows[0]).toMatchObject({ derivedStatus: "PENDING_REFUND", status: "PENDING_BG_CLEARANCE", stageEnteredAt: NOW });

        const later = new Date("2026-04-01T00:00:00Z");
        const closed = await lifecycle.applyTrack(db, TRACK, KEY, "close", { data: { archivedAt: later, refundOwedAt: null }, at: later, actor, reason: "refunded" });
        expect(closed).toEqual({ applied: true, moved: true, from: "PENDING_REFUND", to: "ARCHIVED" });
        expect(rows[0]).toMatchObject({ derivedStatus: "ARCHIVED", status: "ARCHIVED", stageEnteredAt: later });
    });

    it("rolls back the columns, the stamp, the stored status and the audit row when a hook throws", async () => {
        const { db, rows, audit } = fakeDb([processRow()]);
        const before = { ...rows[0] };
        failHook = true;

        await expect(lifecycle.applyTrack(db, TRACK, KEY, "pay", { data: { paidAt: NOW }, at: NOW, actor, reason: "paid" })).rejects.toThrow("hook failed");

        expect(rows[0]).toEqual(before);
        expect(audit).toEqual([]);
    });

    it("locks the row, reads its status, writes and reads back, stamps, audits, then runs the hook", async () => {
        const { db } = fakeDb([processRow({ blockedAt: null })]);

        await lifecycle.applyTrack(db, TRACK, KEY, "block", { data: { blockedAt: NOW }, at: NOW, actor, reason: "blocked" });

        expect(log).toEqual([
            'SELECT 1 FROM "OrgMembershipProcess" WHERE "id" = $1 FOR UPDATE [11]',
            "findUnique",
            "updateManyAndReturn blockedAt",
            "updateMany stageEnteredAt,status",
            "audit",
            "hook",
        ]);
    });

    it("refuses, writing nothing, an event the row's derived status does not allow", async () => {
        const { db, rows, audit } = fakeDb([processRow({ submittedAt: null })]);
        const before = { ...rows[0] };

        expect(await lifecycle.applyTrack(db, TRACK, KEY, "pay", { data: { paidAt: NOW }, actor, reason: "x" })).toEqual({ applied: false, at: "INTAKE" });
        expect(rows[0]).toEqual(before);
        expect(audit).toEqual([]);
    });

    it("refuses, writing nothing, when the extra conditions do not match", async () => {
        const { db, rows, audit } = fakeDb([processRow({ blockedAt: EARLIER, paidAt: EARLIER })]);
        const before = { ...rows[0] };

        expect(await lifecycle.applyTrack(db, TRACK, KEY, "pay", { data: { paidAt: NOW }, where: { paidAt: null }, actor, reason: "x" })).toEqual({
            applied: false,
            at: "BLOCKED",
        });
        expect(rows[0]).toEqual(before);
        expect(audit).toEqual([]);
    });

    it("refuses a missing row", async () => {
        const { db } = fakeDb([]);
        expect(await lifecycle.applyTrack(db, TRACK, KEY, "submit", { data: { submittedAt: NOW }, actor, reason: "x" })).toEqual({ applied: false, at: null });
    });

    it("throws on a track column the event does not write, before touching the row", async () => {
        const { db } = fakeDb([processRow()]);
        await expect(lifecycle.applyTrack(db, TRACK, KEY, "pay", { data: { paidAt: NOW, blockedAt: NOW }, actor, reason: "x" })).rejects.toThrow(
            'OrgMembershipProcess event "pay" does not write blockedAt.',
        );
        expect(log).toEqual([]);
    });
});
