/**
 * The expense machine on the lifecycle engine against the xstate machine it replaced,
 * exhaustively: every state, every old event, and every combination of the five flags the old
 * machine could read (32): the four its events carried and the context's `hasCapital`.
 * `OLD_MACHINE` is the old definition's table, copied as data: the old machine's events, and for
 * its three guarded events their guards in order.
 */
import { route, transitionsOf } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import type { ExpenseState } from "../../db/schema";
import { EXPENSE_STATES, expenseMachine, type ExpenseMove } from "../../workflows/expense.machine";
import { allApprovalsTerminal, capitalReviewSubmitted, flowStarted } from "../../workflows/expense.routing";
import { isLegalTransition, resolveNextState } from "../../workflows/expense.invariants";
import type { ExpenseEvent } from "../../workflows/expense.events";

type OldEvent = ExpenseEvent["type"];
type Flags = { allOwnersResolved: boolean; anyRejected: boolean; hasCapital: boolean; hasCapitalItems: boolean; contextHasCapital: boolean };
type Guard = Exclude<keyof Flags, "contextHasCapital">;
type Target = ExpenseState | readonly { guard?: Guard; target: ExpenseState }[];

const REOPEN = { APPROVAL_REOPENED: "owner_approval" } as const;

const OLD_MACHINE: Record<ExpenseState, Partial<Record<OldEvent, Target>>> = {
  pending: { FLOW_STARTED: [{ guard: "allOwnersResolved", target: "owner_approval" }, { target: "assign_ownership" }] },
  assign_ownership: { ALL_OWNERS_ASSIGNED: "owner_approval" },
  owner_approval: {
    ALL_APPROVALS_TERMINAL: [{ guard: "anyRejected", target: "rejected" }, { guard: "hasCapital", target: "capital_review" }, { target: "qb_pending" }],
  },
  capital_review: { CAPITAL_REVIEW_SUBMITTED: [{ guard: "hasCapitalItems", target: "set_depreciation_cycle" }, { target: "qb_pending" }] },
  set_depreciation_cycle: { DEPRECIATION_SET: "qb_pending" },
  qb_pending: { HOLDS_CREATED: "qb_on_hold", QB_COMPLETE: "qb_complete", QB_ERROR: "qb_error", QB_SKIPPED: "qb_skipped", ...REOPEN },
  qb_on_hold: { HOLDS_RESOLVED: "qb_pending", QB_ERROR: "qb_error", ...REOPEN },
  qb_error: { RESUBMIT: "qb_pending", ...REOPEN },
  qb_complete: {},
  qb_skipped: {},
  rejected: {},
};

/** Where the old machine sent an expense; an event it did not handle left the state as it was. */
function oldNext(state: ExpenseState, event: OldEvent, flags: Flags): ExpenseState {
  const target = OLD_MACHINE[state][event];
  if (target === undefined) return state;
  if (typeof target === "string") return target;
  const picked = target.find((t) => t.guard === undefined || flags[t.guard]);
  if (!picked) throw new Error("every guarded event has a fallback");
  return picked.target;
}

/** The old event with its payload, as a caller sent it. */
function oldEvent(type: OldEvent, f: Flags): ExpenseEvent {
  switch (type) {
    case "FLOW_STARTED":
      return { type, allOwnersResolved: f.allOwnersResolved };
    case "ALL_APPROVALS_TERMINAL":
      return { type, anyRejected: f.anyRejected, hasCapital: f.hasCapital };
    case "CAPITAL_REVIEW_SUBMITTED":
      return { type, hasCapitalItems: f.hasCapitalItems };
    default:
      return { type };
  }
}

const ROUTERS = { FLOW_STARTED: flowStarted, ALL_APPROVALS_TERMINAL: allApprovalsTerminal, CAPITAL_REVIEW_SUBMITTED: capitalReviewSubmitted } as const;
type Routed = keyof typeof ROUTERS;

/** The engine event each unguarded old event became. */
const RENAMED: Record<Exclude<OldEvent, Routed>, ExpenseMove> = {
  ALL_OWNERS_ASSIGNED: "ownersAssigned",
  APPROVAL_REOPENED: "reopenApproval",
  DEPRECIATION_SET: "setDepreciation",
  HOLDS_CREATED: "holdsCreated",
  HOLDS_RESOLVED: "holdsResolved",
  QB_COMPLETE: "qbComplete",
  QB_SKIPPED: "qbSkipped",
  QB_ERROR: "qbError",
  RESUBMIT: "resubmit",
};

function routed(event: Routed, state: ExpenseState, f: Flags): ExpenseMove {
  switch (event) {
    case "FLOW_STARTED":
      return route(flowStarted, state, f);
    case "ALL_APPROVALS_TERMINAL":
      return route(allApprovalsTerminal, state, f);
    case "CAPITAL_REVIEW_SUBMITTED":
      return route(capitalReviewSubmitted, state, f);
  }
}

const isRouted = (event: OldEvent): event is Routed => event in ROUTERS;

/** The engine event an old event becomes from `state`, or null when the engine refuses it there. */
function newEvent(state: ExpenseState, event: OldEvent, f: Flags): ExpenseMove | null {
  if (isRouted(event)) {
    const router = ROUTERS[event];
    return router.from.includes(state) ? routed(event, state, f) : null;
  }
  const move = RENAMED[event];
  return expenseMachine.events[move].from.includes(state) ? move : null;
}

/** Where the engine sends an expense: the picked event's destination, else nowhere. */
function newNext(state: ExpenseState, event: OldEvent, f: Flags): ExpenseState {
  const move = newEvent(state, event, f);
  return move === null ? state : expenseMachine.events[move].to;
}

const OLD_EVENTS = [...Object.keys(ROUTERS), ...Object.keys(RENAMED)] as OldEvent[];
const FLAGS = ["allOwnersResolved", "anyRejected", "hasCapital", "hasCapitalItems", "contextHasCapital"] as const satisfies readonly (keyof Flags)[];

const combinations: Flags[] = Array.from({ length: 1 << FLAGS.length }, (_, mask) => {
  const entries = FLAGS.map((flag, bit): [string, boolean] => [flag, (mask & (1 << bit)) !== 0]);
  return Object.fromEntries(entries) as Flags;
});

describe("expense machine equivalence", () => {
  it("covers 32 flag combinations for each of the 11 states and 12 events", () => {
    expect(combinations).toHaveLength(32);
    expect(EXPENSE_STATES).toHaveLength(11);
    expect(OLD_EVENTS).toHaveLength(12);
  });

  it("the copied table is the old xstate machine", () => {
    for (const state of EXPENSE_STATES) {
      for (const event of OLD_EVENTS) {
        expect(OLD_MACHINE[state][event] !== undefined, `${state} ${event} legal`).toBe(isLegalTransition(state, event));
        for (const f of combinations) {
          expect(oldNext(state, event, f), `${state} ${event} ${JSON.stringify(f)}`).toBe(resolveNextState(state, oldEvent(event, f), { hasCapital: f.contextHasCapital }));
        }
      }
    }
  });

  it("route plus the event's destination is where the old machine went", () => {
    for (const state of EXPENSE_STATES) {
      for (const event of OLD_EVENTS) {
        for (const f of combinations) {
          expect(newNext(state, event, f), `${state} ${event} ${JSON.stringify(f)}`).toBe(oldNext(state, event, f));
        }
      }
    }
  });

  it("refuses every move the old machine refused, and only those", () => {
    for (const state of EXPENSE_STATES) {
      for (const event of OLD_EVENTS) {
        for (const f of combinations) {
          expect(newEvent(state, event, f) === null, `${state} ${event} ${JSON.stringify(f)}`).toBe(OLD_MACHINE[state][event] === undefined);
        }
      }
    }
  });

  it("has exactly the old machine's edges, and no move that stays put", () => {
    const edge = (from: string, to: string) => `${from} -> ${to}`;
    const oldEdges = new Set(
      EXPENSE_STATES.flatMap((state) =>
        Object.values(OLD_MACHINE[state]).flatMap((target) => (typeof target === "string" ? [target] : target.map((t) => t.target))).map((to) => edge(state, to)),
      ),
    );
    const newEdges = new Set(transitionsOf(expenseMachine).filter((t) => t.from !== "∅").map((t) => edge(t.from, t.to)));
    expect([...newEdges].filter((e) => !oldEdges.has(e))).toEqual([]);
    expect([...oldEdges].filter((e) => !newEdges.has(e))).toEqual([]);
    for (const spec of Object.values(expenseMachine.events)) expect(spec.from).not.toContain(spec.to);
  });
});
