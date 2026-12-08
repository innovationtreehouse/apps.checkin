/**
 * The step engine against a test-only machine over ProgramParticipant and an
 * in-memory table. No database: the fake client stands in for a transaction,
 * records the audit rows written, and can let a concurrent write land between
 * the engine's read and its compare-and-set.
 */
import type { ProgramParticipantStatus } from "@/generated/prisma/client";
import { systemActor } from "@/lib/auditActor";
import type { DbClient } from "@/lib/db-client";
import type { Equal, Expect } from "..";
import { checkAdmission, matchesWhere } from "../admission";
import { applySteps, createAs, defineStepMachine, remove, stepTransitionsOf, type Step, type StepApplyOptions, type StepsApplied } from "../machine";
import type { SealedTx } from "../sealed";

type Row = {
    programId: number;
    personId: number;
    status: ProgramParticipantStatus;
    inventoryHeldAt: Date | null;
    isPaymentPlanRequested: boolean;
    endedAt: Date | null;
    reservedById: number | null;
};

const SEAT = defineStepMachine("ProgramParticipant")({
    key: ["programId", "personId"],
    entity: "personId",
    secondary: "programId",
    columns: ["status", "inventoryHeldAt", "isPaymentPlanRequested"],
    statuses: ["PENDING", "ACTIVE", "WITHDRAWN", "RESERVED"],
    states: ["OPEN", "HELD", "DONE", "GONE", "KEPT"],
    classify: (row) => {
        switch (row.status) {
            case "PENDING":
                return row.inventoryHeldAt ? "HELD" : "OPEN";
            case "ACTIVE":
                return row.inventoryHeldAt ? null : "DONE";
            case "WITHDRAWN":
                return row.inventoryHeldAt ? null : "GONE";
            case "RESERVED":
                return "KEPT";
        }
    },
    creates: {
        join: { to: "OPEN", actor: "user", data: () => ({ status: "PENDING" }) },
        reserve: { to: "KEPT", actor: "leader", data: () => ({ status: "RESERVED" }) },
    },
    steps: {
        flag: { where: { status: "PENDING", isPaymentPlanRequested: false }, data: () => ({ isPaymentPlanRequested: true }) },
        hold: { where: { status: "PENDING", inventoryHeldAt: null }, data: (now) => ({ inventoryHeldAt: now }) },
        finishHeld: { where: { status: "PENDING", inventoryHeldAt: { not: null } }, data: () => ({ status: "ACTIVE", inventoryHeldAt: null }) },
        finishOpen: { where: { status: "PENDING", inventoryHeldAt: null }, data: () => ({ status: "ACTIVE" }) },
        leave: { where: { status: { in: ["PENDING", "ACTIVE"] } }, data: () => ({ status: "WITHDRAWN" }) },
        release: { where: { status: "WITHDRAWN", inventoryHeldAt: { not: null } }, data: () => ({ inventoryHeldAt: null }) },
    },
    events: {
        ask: { from: ["OPEN"], to: "HELD", actor: "user", steps: ["flag", "hold"] },
        finishHeld: { from: ["HELD"], to: "DONE", actor: "system", steps: ["finishHeld"] },
        finishOpen: { from: ["OPEN"], to: "DONE", actor: "system", steps: ["finishOpen"] },
        leave: { from: ["OPEN", "HELD", "DONE"], to: "GONE", actor: "admin", steps: ["leave", "release"], admittedBy: "leave" },
    },
    removals: {
        drop: { from: ["KEPT"], actor: "leader", where: { status: "RESERVED" } },
    },
});

type SeatState = (typeof SEAT.states)[number];
export type _EventsInferred = Expect<Equal<keyof typeof SEAT.events, "ask" | "finishHeld" | "finishOpen" | "leave">>;
export type _StatesInferred = Expect<Equal<SeatState, "OPEN" | "HELD" | "DONE" | "GONE" | "KEPT">>;
type Assignable<A, B> = [A] extends [B] ? true : false;
export type _ApplyTakesSealedTx = Expect<Equal<Assignable<SealedTx, Parameters<typeof applySteps>[0]>, true>>;
export type _MatchedByStep = Expect<Equal<StepsApplied<SeatState, "a" | "b">["matched"], Partial<Record<"a" | "b", number>>>>;
type SeatWith = NonNullable<StepApplyOptions<"ProgramParticipant", (typeof SEAT.columns)[number]>["with"]>;
export type _WithRefusesStateColumns = Expect<Equal<[Assignable<{ status: "ACTIVE" }, SeatWith>, Assignable<{ inventoryHeldAt: Date }, SeatWith>], [false, false]>>;
export type _WithTakesOtherColumns = Expect<Equal<Assignable<{ endedAt: Date; reservedById: null }, SeatWith>, true>>;

const actor = systemActor("system:dev-seed");
const HELD_AT = new Date("2026-01-01T00:00:00Z");

class NotFound extends Error {
    code = "P2025";
}

function seat(status: ProgramParticipantStatus, held: boolean, extra: Partial<Row> = {}): Row {
    return { programId: 7, personId: 3, status, inventoryHeldAt: held ? HELD_AT : null, isPaymentPlanRequested: false, endedAt: null, reservedById: null, ...extra };
}

/** An in-memory ProgramParticipant table behind the delegate methods the engine calls. */
function fakeDb(rows: Row[], opts: { beforeUpdate?: (row: Row) => void } = {}) {
    const audit: Record<string, unknown>[] = [];
    const calls: string[] = [];
    const tx = {
        $queryRawUnsafe: async (sql: string, ...values: unknown[]) => {
            calls.push(`${sql} ${JSON.stringify(values)}`);
            return [];
        },
        programParticipant: {
            findFirst: async ({ where }: { where: object }) => {
                calls.push("findFirst");
                const row = rows.find((r) => matchesWhere(r, where));
                return row ? { ...row } : null;
            },
            updateMany: async ({ where, data }: { where: object; data: Partial<Row> }) => {
                for (const row of rows) opts.beforeUpdate?.(row);
                const hit = rows.filter((r) => matchesWhere(r, where));
                for (const r of hit) Object.assign(r, data);
                return { count: hit.length };
            },
            create: async ({ data }: { data: Pick<Row, "programId" | "personId" | "status"> & Partial<Row> }) => {
                const row = { inventoryHeldAt: null, isPaymentPlanRequested: false, endedAt: null, reservedById: null, ...data };
                rows.push(row);
                return { ...row };
            },
            delete: async ({ where }: { where: { programId_personId: { programId: number; personId: number }; AND: object[] } }) => {
                const { programId_personId: key, AND } = where;
                const index = rows.findIndex((r) => r.programId === key.programId && r.personId === key.personId && matchesWhere(r, { AND }));
                if (index < 0) throw new NotFound("Record to delete does not exist.");
                return rows.splice(index, 1)[0];
            },
        },
        auditLog: {
            create: async ({ data }: { data: Record<string, unknown> }) => {
                audit.push(data);
                return data;
            },
        },
        $transaction: <T>(fn: (inner: unknown) => Promise<T>) => fn(tx),
    };
    return { db: tx as unknown as DbClient, rows, audit, calls };
}

const KEY = { programId: 7, personId: 3 };

/** One sample row per named state, plus two rows no state describes. */
const SAMPLES: Row[] = [
    seat("PENDING", false),
    seat("PENDING", false, { isPaymentPlanRequested: true }),
    seat("PENDING", true),
    seat("ACTIVE", false),
    seat("WITHDRAWN", false),
    seat("RESERVED", false),
    seat("ACTIVE", true),
    seat("WITHDRAWN", true),
];

describe("stepTransitionsOf", () => {
    it("derives the creations, one edge per source state of each event, and the removals", () => {
        const edges = stepTransitionsOf(SEAT).map((t) => `${t.from}>${t.to}:${t.event}`);
        expect(edges).toEqual([
            "∅>OPEN:join",
            "∅>KEPT:reserve",
            "OPEN>HELD:ask",
            "HELD>DONE:finishHeld",
            "OPEN>DONE:finishOpen",
            "OPEN>GONE:leave",
            "HELD>GONE:leave",
            "DONE>GONE:leave",
            "KEPT>∅:drop",
        ]);
    });
});

describe("checkAdmission", () => {
    it("finds the test machine's filters and named states in agreement", () => {
        expect(checkAdmission(SEAT, SAMPLES)).toEqual([]);
    });

    it("reports a filter that takes a state its event does not leave from, and one that refuses a state it does", () => {
        const fromHeld: readonly SeatState[] = ["HELD"];
        const loose = { ...SEAT, events: { ...SEAT.events, finishOpen: { ...SEAT.events.finishOpen, from: fromHeld } } };
        expect(checkAdmission(loose, SAMPLES)).toEqual([
            { event: "finishOpen", state: "OPEN", admits: true },
            { event: "finishOpen", state: "HELD", admits: false },
        ]);
    });

    it("reports a removal whose filter disagrees with its states", () => {
        const wide = { ...SEAT, removals: { drop: { ...SEAT.removals.drop, where: {} } } };
        expect(checkAdmission(wide, SAMPLES).map((m) => `${m.event} ${m.state}`)).toEqual(["drop OPEN", "drop HELD", "drop DONE", "drop GONE"]);
    });

    it("runs the steps before the admitting one first", () => {
        const holdOnceFlagged: Step<"ProgramParticipant"> = {
            where: { status: "PENDING", inventoryHeldAt: null, isPaymentPlanRequested: true },
            data: SEAT.steps.hold.data,
        };
        const flagFirst = { ...SEAT, steps: { ...SEAT.steps, hold: holdOnceFlagged } };
        expect(checkAdmission(flagFirst, SAMPLES)).toEqual([]);
        const onlyHold: readonly (keyof typeof SEAT.steps)[] = ["hold"];
        const holdAlone = { ...flagFirst, events: { ...SEAT.events, ask: { ...SEAT.events.ask, steps: onlyHold } } };
        expect(checkAdmission(holdAlone, SAMPLES)).toEqual([{ event: "ask", state: "OPEN", admits: false }]);
    });

    it("refuses to pass without a sample row in every named state", () => {
        expect(() => checkAdmission(SEAT, SAMPLES.filter((r) => r.status !== "RESERVED"))).toThrow("No sample row is in KEPT.");
    });

    it("refuses a filter operator it cannot read", () => {
        expect(() => matchesWhere(seat("PENDING", false), { personId: { gt: 1 } })).toThrow('cannot read the filter operator "gt"');
    });
});

describe("applySteps", () => {
    const events = Object.keys(SEAT.events) as (keyof typeof SEAT.events)[];
    const cases = events.flatMap((event) => SAMPLES.slice(0, 6).map((row) => ({ event, row, state: SEAT.classify(row) })));

    it.each(cases)("$event from $state", async ({ event, row }) => {
        const { from, to } = SEAT.events[event];
        const state = SEAT.classify(row);
        const { db, rows, audit } = fakeDb([{ ...row }]);

        const result = await applySteps(db, SEAT, KEY, event, { actor, reason: "test" });

        if (state !== null && from.includes(state)) {
            expect(result).toMatchObject({ applied: true, from: state, to });
            expect(SEAT.classify(rows[0])).toBe(to);
            expect(audit).toHaveLength(1);
        } else {
            expect(result).toMatchObject({ applied: false, at: SEAT.classify(rows[0]) });
            expect(audit).toHaveLength(0);
        }
    });

    it("runs the steps after the admitting one, reporting what each matched", async () => {
        const { db, rows } = fakeDb([seat("PENDING", true)]);
        const result = await applySteps(db, SEAT, KEY, "leave", { actor, reason: "x" });
        expect(result).toEqual({ matched: { leave: 1, release: 1 }, applied: true, from: "HELD", to: "GONE" });
        expect(rows[0]).toMatchObject({ status: "WITHDRAWN", inventoryHeldAt: null });
    });

    it("skips the steps after the admitting one when it refuses", async () => {
        const { db, rows } = fakeDb([seat("WITHDRAWN", true)]);
        const result = await applySteps(db, SEAT, KEY, "leave", { actor, reason: "x" });
        expect(result).toEqual({ matched: { leave: 0 }, applied: false, at: null });
        expect(rows[0].inventoryHeldAt).toBe(HELD_AT);
    });

    it("runs the steps before the admitting one even when it refuses", async () => {
        const { db, rows } = fakeDb([seat("PENDING", true)]);
        const result = await applySteps(db, SEAT, KEY, "ask", { actor, reason: "x" });
        expect(result).toEqual({ matched: { flag: 1, hold: 0 }, applied: false, at: "HELD" });
        expect(rows[0].isPaymentPlanRequested).toBe(true);
    });

    it("puts the extra conditions and columns on the admitting step only", async () => {
        const { db, rows } = fakeDb([seat("PENDING", true)]);
        const refused = await applySteps(db, SEAT, KEY, "leave", { actor, reason: "x", where: { status: "ACTIVE" } });
        expect(refused).toMatchObject({ applied: false, at: "HELD" });

        const ended = new Date("2026-02-01T00:00:00Z");
        await applySteps(db, SEAT, KEY, "leave", { actor, reason: "x", with: { endedAt: ended } });
        expect(rows[0]).toMatchObject({ status: "WITHDRAWN", inventoryHeldAt: null, endedAt: ended });
    });

    it("refuses when a concurrent write wins the compare-and-set, reporting the state it left", async () => {
        const { db, audit } = fakeDb([seat("PENDING", false)], {
            beforeUpdate: (row) => {
                row.status = "ACTIVE";
            },
        });
        expect(await applySteps(db, SEAT, KEY, "finishOpen", { actor, reason: "x" })).toEqual({ matched: { finishOpen: 0 }, applied: false, at: "DONE" });
        expect(audit).toHaveLength(0);
    });

    it("locks the row by its key before it reads the state", async () => {
        const { db, calls } = fakeDb([seat("PENDING", false)]);
        await applySteps(db, SEAT, KEY, "finishOpen", { actor, reason: "x" });
        expect(calls.slice(0, 2)).toEqual(['SELECT 1 FROM "ProgramParticipant" WHERE "programId" = $1 AND "personId" = $2 FOR UPDATE [7,3]', "findFirst"]);
    });

    it("refuses a missing row", async () => {
        const { db } = fakeDb([]);
        expect(await applySteps(db, SEAT, KEY, "finishOpen", { actor, reason: "x" })).toEqual({ matched: { finishOpen: 0 }, applied: false, at: null });
    });

    it("throws on an event the machine does not declare", async () => {
        const { db } = fakeDb([seat("PENDING", false)]);
        const undeclared: string = "rejoin";
        await expect(applySteps(db, SEAT, KEY, undeclared as "leave", { actor, reason: "x" })).rejects.toThrow('ProgramParticipant has no event "rejoin"');
    });

    it("writes its own audit row: the named states, the reason and the extras, on the key's columns", async () => {
        const { db, audit } = fakeDb([seat("PENDING", false)]);
        await applySteps(db, SEAT, KEY, "finishOpen", { actor, reason: "paid", audit: { orderId: "9" } });
        expect(audit).toEqual([
            {
                ...actor,
                action: "EDIT",
                tableName: "ProgramParticipant",
                affectedEntityId: 3,
                secondaryAffectedEntity: 7,
                oldData: { status: "OPEN" },
                newData: { orderId: "9", status: "DONE", reason: "paid" },
            },
        ]);
    });

    it("writes the caller's audit row, for the row as the move left it", async () => {
        const { db, audit } = fakeDb([seat("PENDING", true)]);
        await applySteps(db, SEAT, KEY, "leave", { actor, record: (row) => ({ newData: { status: row.status, held: row.inventoryHeldAt !== null } }) });
        expect(audit).toEqual([
            { ...actor, action: "EDIT", tableName: "ProgramParticipant", affectedEntityId: 3, secondaryAffectedEntity: 7, newData: { status: "WITHDRAWN", held: false } },
        ]);
    });

    it("writes no audit row when the caller asks for none", async () => {
        const { db, rows, audit } = fakeDb([seat("PENDING", false)]);
        await applySteps(db, SEAT, KEY, "finishOpen", { actor, record: "none" });
        expect(rows[0].status).toBe("ACTIVE");
        expect(audit).toHaveLength(0);
    });
});

describe("createAs", () => {
    it("creates the row with its creation's state columns, and writes no audit row", async () => {
        const { db, rows, audit } = fakeDb([]);
        const row = await createAs(db, SEAT, "reserve", { programId: 7, personId: 3, reservedById: 5 });
        expect(SEAT.classify(row)).toBe("KEPT");
        expect(rows[0]).toMatchObject({ programId: 7, personId: 3, status: "RESERVED", reservedById: 5 });
        expect(audit).toHaveLength(0);
    });
});

describe("remove", () => {
    it("deletes the row and returns it with the state it was in, auditing the delete", async () => {
        const { db, rows, audit } = fakeDb([seat("RESERVED", false)]);
        const { row, from } = await remove(db, SEAT, KEY, "drop", { actor, reason: "declined" });
        expect(from).toBe("KEPT");
        expect(row.status).toBe("RESERVED");
        expect(rows).toHaveLength(0);
        expect(audit).toEqual([
            {
                ...actor,
                action: "DELETE",
                tableName: "ProgramParticipant",
                affectedEntityId: 3,
                secondaryAffectedEntity: 7,
                oldData: { status: "KEPT" },
                newData: { status: null, reason: "declined" },
            },
        ]);
    });

    it("throws Prisma's not-found error for a row its filter or the extra conditions do not take", async () => {
        const { db, rows, audit } = fakeDb([seat("PENDING", false), seat("RESERVED", false, { personId: 4 })]);
        await expect(remove(db, SEAT, KEY, "drop", { actor, reason: "x" })).rejects.toMatchObject({ code: "P2025" });
        await expect(remove(db, SEAT, { programId: 7, personId: 4 }, "drop", { actor, reason: "x", where: { reservedById: 1 } })).rejects.toMatchObject({
            code: "P2025",
        });
        expect(rows).toHaveLength(2);
        expect(audit).toHaveLength(0);
    });

    it("writes the caller's audit row for the deleted row", async () => {
        const { db, audit } = fakeDb([seat("RESERVED", false)]);
        await remove(db, SEAT, KEY, "drop", { actor, record: (row) => ({ oldData: { status: row.status } }) });
        expect(audit).toEqual([
            { ...actor, action: "DELETE", tableName: "ProgramParticipant", affectedEntityId: 3, secondaryAffectedEntity: 7, oldData: { status: "RESERVED" } },
        ]);
    });
});
