/**
 * The expense machine's routing and its refusals. Tests cover the routers' branches (the facts
 * picking the right next state) and the moves the machine has no edge for, which is what stops an
 * expense skipping or repeating a stage.
 */
import { describe, it, expect } from "vitest";
import { route } from "@checkin/lifecycle";
import { EXPENSE_STATES, expenseMachine, FINAL_STATES, type ExpenseMove } from "../../workflows/expense.machine";
import { allApprovalsTerminal, capitalReviewSubmitted, flowStarted } from "../../workflows/expense.routing";

const to = (event: ExpenseMove) => expenseMachine.events[event].to;
const leaves = (state: string, event: ExpenseMove) => expenseMachine.events[event].from.some((s) => s === state);

describe("expense machine — routed branching", () => {
  it("routes resolved owners straight to owner_approval, unresolved to assign_ownership", () => {
    expect(to(route(flowStarted, "pending", { allOwnersResolved: true }))).toBe("owner_approval");
    expect(to(route(flowStarted, "pending", { allOwnersResolved: false }))).toBe("assign_ownership");
  });

  it("routes owner approval's end by rejection, then capital", () => {
    const end = (anyRejected: boolean, hasCapital: boolean) => to(route(allApprovalsTerminal, "owner_approval", { anyRejected, hasCapital }));
    expect(end(false, true)).toBe("capital_review");
    expect(end(false, false)).toBe("qb_pending");
    expect(end(true, false)).toBe("rejected");
    expect(end(true, true)).toBe("rejected");
  });

  it("requires depreciation only when capital items remain", () => {
    expect(to(route(capitalReviewSubmitted, "capital_review", { hasCapitalItems: true }))).toBe("set_depreciation_cycle");
    expect(to(route(capitalReviewSubmitted, "capital_review", { hasCapitalItems: false }))).toBe("qb_pending");
    expect(to("setDepreciation")).toBe("qb_pending");
  });

  it("models the hold/resolve loop in QB processing", () => {
    expect(leaves("qb_pending", "holdsCreated") && to("holdsCreated")).toBe("qb_on_hold");
    expect(leaves("qb_on_hold", "holdsResolved") && to("holdsResolved")).toBe("qb_pending");
  });
});

describe("expense machine — legal vs illegal moves", () => {
  it("refuses an event the state does not leave by", () => {
    expect(leaves("pending", "qbComplete")).toBe(false);
    expect(leaves("qb_pending", "qbError")).toBe(true);
    expect(() => route(flowStarted, "qb_pending", { allOwnersResolved: true })).toThrow();
  });

  it("returns an expense in a QuickBooks step to owner approval when an approval reopens", () => {
    for (const state of ["qb_pending", "qb_on_hold", "qb_error"]) expect(leaves(state, "reopenApproval")).toBe(true);
    expect(to("reopenApproval")).toBe("owner_approval");
    for (const state of ["pending", "assign_ownership", "owner_approval", "capital_review", "set_depreciation_cycle", "qb_complete", "qb_skipped", "rejected"]) {
      expect(leaves(state, "reopenApproval")).toBe(false);
    }
  });

  it("lets finance settle only an expense that could not be prepared", () => {
    expect(expenseMachine.events.settleByFinance).toMatchObject({ from: ["qb_error"], to: "qb_complete" });
  });

  it("lets finance skip an expense that waits for the Board from any open state after intake", () => {
    for (const state of EXPENSE_STATES) {
      const open = state !== "pending" && state !== "qb_error" && !FINAL_STATES.some((s) => s === state);
      expect(leaves(state, "skipBeforeBoard"), state).toBe(open);
    }
    expect(to("skipBeforeBoard")).toBe("qb_complete");
  });

  it("never leaves a final state", () => {
    for (const state of FINAL_STATES) {
      expect(Object.values(expenseMachine.events).some((spec) => spec.from.some((s) => s === state))).toBe(false);
    }
  });
});
