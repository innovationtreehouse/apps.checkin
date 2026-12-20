/**
 * The engine against a test-only machine and an in-memory table. No database:
 * the fake client stands in for a transaction, records the audit rows written,
 * and can let a concurrent write land between the engine's read and its
 * compare-and-set.
 */
import type { OrgMembershipStatus } from "@/generated/prisma/client";
import { systemActor } from "@/lib/auditActor";
import type { DbClient } from "@/lib/db-client";
import type { Equal, Expect } from "..";
import type { SealedClient, SealedTx } from "../sealed";
import { apply, create, defineMachine, transitionsOf, type AllStates } from "../machine";

type Status = OrgMembershipStatus;
type Row = { id: number; status: Status; householdId: number; isVolunteerFamily: boolean };

const entered: { id: number; householdId: number }[] = [];

const GATE = defineMachine({
    model: "OrgMembership",
    states: ["NONE", "ACTIVE", "REVOKED", "DENIED"],
    create: { to: "NONE", actor: "system" },
    events: {
        open: { from: ["NONE", "REVOKED", "ACTIVE"], to: "ACTIVE", actor: "system" },
        close: { from: ["ACTIVE"], to: "REVOKED", actor: "board" },
        bar: { from: ["NONE", "ACTIVE", "REVOKED"], to: "DENIED", actor: "board" },
        lift: { from: ["DENIED"], to: "NONE", actor: "board" },
    },
    secondary: "householdId",
    onEnter: {
        DENIED: async (_tx, row) => {
            entered.push({ id: row.id, householdId: row.householdId });
        },
    },
});

type GateEvent = keyof typeof GATE.events;
export type _EventsInferred = Expect<Equal<GateEvent, "open" | "close" | "bar" | "lift">>;

type Assignable<A, B> = [A] extends [B] ? true : false;

// A machine must list every value of its model's status enum.
export type _AllStatesListed = Expect<Equal<AllStates<"OrgMembership", Status>, readonly Status[]>>;
type PartialSpec = Parameters<typeof defineMachine<"OrgMembership", "NONE" | "ACTIVE", "go">>[0];
export type _PartialMachineRejected = Expect<
    Equal<
        Assignable<
            {
                model: "OrgMembership";
                states: readonly ("NONE" | "ACTIVE")[];
                create: { to: "NONE"; actor: "system" };
                events: { go: { from: readonly "NONE"[]; to: "ACTIVE"; actor: "system" } };
            },
            PartialSpec
        >,
        false
    >
>;
type FullSpec = Parameters<typeof defineMachine<"OrgMembership", Status, "go">>[0];
export type _FullMachineAccepted = Expect<
    Equal<
        Assignable<
            {
                model: "OrgMembership";
                states: readonly Status[];
                create: { to: "NONE"; actor: "system" };
                events: { go: { from: readonly "NONE"[]; to: "ACTIVE"; actor: "system" } };
            },
            FullSpec
        >,
        true
    >
>;

// The engine takes the sealed clients the app holds.
export type _ApplyTakesSealedTx = Expect<Equal<Assignable<SealedTx, Parameters<typeof apply>[0]>, true>>;
export type _CreateTakesSealedClient = Expect<Equal<Assignable<SealedClient, Parameters<typeof create>[0]>, true>>;

const actor = systemActor("system:dev-seed");

type Where = Record<string, unknown>;

/** An in-memory OrgMembership table behind the delegate methods the engine calls. */
function fakeDb(rows: Row[], opts: { beforeUpdate?: (row: Row) => void } = {}) {
    const audit: Record<string, unknown>[] = [];
    const matches = (row: Row, where: Where): boolean =>
        Object.entries(where).every(([key, value]) =>
            key === "AND" ? (value as Where[]).every((clause) => matches(row, clause)) : row[key as keyof Row] === value,
        );
    const tx = {
        orgMembership: {
            findUnique: async ({ where }: { where: { id: number } }) => {
                const row = rows.find((r) => r.id === where.id);
                return row ? { ...row } : null;
            },
            findFirst: async ({ where }: { where: { id: number } }) => {
                const row = rows.find((r) => r.id === where.id);
                return row ? { ...row } : null;
            },
            updateMany: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
                const row = rows.find((r) => r.id === where.id);
                if (row) opts.beforeUpdate?.(row);
                const hit = rows.filter((r) => matches(r, where));
                for (const r of hit) Object.assign(r, data);
                return { count: hit.length };
            },
            create: async ({ data }: { data: Omit<Row, "id"> }) => {
                const row = { ...data, id: rows.length + 1 };
                rows.push(row);
                return { id: row.id };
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
    return { db: tx as unknown as DbClient, rows, audit };
}

const STATES: readonly Status[] = ["NONE", "ACTIVE", "REVOKED", "DENIED"];

beforeEach(() => {
    entered.length = 0;
});

describe("transitionsOf", () => {
    it("derives one edge per source state, skipping the no-op, plus the create edge", () => {
        const edges = transitionsOf(GATE).map((t) => `${t.from}>${t.to}:${t.event}`);
        expect(edges).toEqual([
            "∅>NONE:create",
            "NONE>ACTIVE:open",
            "REVOKED>ACTIVE:open",
            "ACTIVE>REVOKED:close",
            "NONE>DENIED:bar",
            "ACTIVE>DENIED:bar",
            "REVOKED>DENIED:bar",
            "DENIED>NONE:lift",
        ]);
    });
});

describe("apply", () => {
    const cases = (Object.keys(GATE.events) as GateEvent[]).flatMap((event) => STATES.map((state) => ({ event, state })));

    it.each(cases)("$event from $state", async ({ event, state }) => {
        const { from, to } = GATE.events[event];
        const { db, rows, audit } = fakeDb([{ id: 1, status: state, householdId: 9, isVolunteerFamily: false }]);

        const result = await apply(db, GATE, { id: 1 }, event, { actor, reason: "test" });

        if (!from.includes(state)) {
            expect(result).toEqual({ applied: false, at: state });
            expect(rows[0].status).toBe(state);
            expect(audit).toHaveLength(0);
        } else if (state === to) {
            expect(result).toEqual({ applied: true, moved: false, from: state, to });
            expect(audit).toHaveLength(0);
        } else {
            expect(result).toEqual({ applied: true, moved: true, from: state, to });
            expect(rows[0].status).toBe(to);
            expect(audit).toHaveLength(1);
        }
    });

    it("is a no-op success when the row is already at the destination", async () => {
        const { db, rows, audit } = fakeDb([{ id: 1, status: "ACTIVE", householdId: 9, isVolunteerFamily: false }]);
        const result = await apply(db, GATE, { id: 1 }, "open", { actor, reason: "renewal", with: { isVolunteerFamily: true } });
        expect(result).toEqual({ applied: true, moved: false, from: "ACTIVE", to: "ACTIVE" });
        expect(rows[0].isVolunteerFamily).toBe(false);
        expect(audit).toHaveLength(0);
    });

    it("throws on an event the machine does not declare", async () => {
        const { db } = fakeDb([{ id: 1, status: "NONE", householdId: 9, isVolunteerFamily: false }]);
        const undeclared: string = "reopen";
        await expect(apply(db, GATE, { id: 1 }, undeclared as GateEvent, { actor, reason: "x" })).rejects.toThrow('OrgMembership has no event "reopen"');
    });

    it("refuses a missing row", async () => {
        const { db } = fakeDb([]);
        expect(await apply(db, GATE, { id: 1 }, "open", { actor, reason: "x" })).toEqual({ applied: false, at: null });
    });

    it("refuses when a concurrent write wins the compare-and-set, reporting the state it left", async () => {
        const { db, audit } = fakeDb([{ id: 1, status: "ACTIVE", householdId: 9, isVolunteerFamily: false }], {
            beforeUpdate: (row) => {
                row.status = "DENIED";
            },
        });
        const result = await apply(db, GATE, { id: 1 }, "close", { actor, reason: "x" });
        expect(result).toEqual({ applied: false, at: "DENIED" });
        expect(audit).toHaveLength(0);
    });

    it("refuses when an extra compare-and-set condition does not hold", async () => {
        const { db, rows } = fakeDb([{ id: 1, status: "ACTIVE", householdId: 9, isVolunteerFamily: false }]);
        const result = await apply(db, GATE, { id: 1 }, "close", { actor, reason: "x", where: { householdId: 8 } });
        expect(result).toEqual({ applied: false, at: "ACTIVE" });
        expect(rows[0].status).toBe("ACTIVE");
    });

    it("writes the other columns in the same statement as the move", async () => {
        const { db, rows } = fakeDb([{ id: 1, status: "NONE", householdId: 9, isVolunteerFamily: false }]);
        await apply(db, GATE, { id: 1 }, "open", { actor, reason: "x", with: { isVolunteerFamily: true } });
        expect(rows[0]).toMatchObject({ status: "ACTIVE", isVolunteerFamily: true });
    });

    it("writes the audit row with the old and new state, the reason and the extras", async () => {
        const { db, audit } = fakeDb([{ id: 1, status: "ACTIVE", householdId: 9, isVolunteerFamily: false }]);
        await apply(db, GATE, { id: 1 }, "close", { actor, reason: "board revoked", audit: { decisionId: 4 } });
        expect(audit).toEqual([
            {
                ...actor,
                action: "EDIT",
                tableName: "OrgMembership",
                affectedEntityId: 1,
                secondaryAffectedEntity: 9,
                oldData: { status: "ACTIVE" },
                newData: { decisionId: 4, status: "REVOKED", reason: "board revoked" },
            },
        ]);
    });

    it("writes the caller's audit row, for the row as the move left it", async () => {
        const { db, audit } = fakeDb([{ id: 1, status: "NONE", householdId: 9, isVolunteerFamily: false }]);
        await apply(db, GATE, { id: 1 }, "open", {
            actor,
            with: { isVolunteerFamily: true },
            record: (row) => ({ action: "CREATE", newData: { status: row.status, volunteer: row.isVolunteerFamily } }),
        });
        expect(audit).toEqual([
            {
                ...actor,
                action: "CREATE",
                tableName: "OrgMembership",
                affectedEntityId: 1,
                secondaryAffectedEntity: 9,
                newData: { status: "ACTIVE", volunteer: true },
            },
        ]);
    });

    it("writes no audit row when the caller asks for none, and still runs the hook", async () => {
        const { db, rows, audit } = fakeDb([{ id: 1, status: "ACTIVE", householdId: 9, isVolunteerFamily: false }]);
        await apply(db, GATE, { id: 1 }, "bar", { actor, record: "none" });
        expect(rows[0].status).toBe("DENIED");
        expect(audit).toHaveLength(0);
        expect(entered).toEqual([{ id: 1, householdId: 9 }]);
    });

    it("runs the on-enter hook for the destination, with the secondary column", async () => {
        const { db } = fakeDb([{ id: 1, status: "REVOKED", householdId: 9, isVolunteerFamily: false }]);
        await apply(db, GATE, { id: 1 }, "bar", { actor, reason: "x" });
        expect(entered).toEqual([{ id: 1, householdId: 9 }]);
    });

    it("runs no hook on a refusal or a move into a state without one", async () => {
        const { db } = fakeDb([{ id: 1, status: "DENIED", householdId: 9, isVolunteerFamily: false }]);
        await apply(db, GATE, { id: 1 }, "bar", { actor, reason: "x" });
        await apply(db, GATE, { id: 1 }, "lift", { actor, reason: "x" });
        expect(entered).toEqual([]);
    });
});

describe("create", () => {
    it("creates the row in the machine's create state", async () => {
        const { db, rows, audit } = fakeDb([]);
        const { id } = await create(db, GATE, { householdId: 3, memberSince: new Date("2026-01-01") });
        expect(rows).toEqual([{ id, householdId: 3, memberSince: new Date("2026-01-01"), status: "NONE" }]);
        expect(audit).toHaveLength(0);
    });
});
