import { defineRouter } from "@checkin/lifecycle";
import type { ExpenseState } from "../db/schema";
import { expenseMachine, type ExpenseMove } from "./expense.machine";

/** The facts a new expense's flow starts from. */
export type FlowFacts = { allOwnersResolved: boolean };
/** The facts owner approval ends on, once every line's approval is terminal. */
export type ApprovalFacts = { anyRejected: boolean; hasCapital: boolean };
/** The facts capital review ends on. */
export type CapitalFacts = { hasCapitalItems: boolean };

/** Where a new expense waits first: owner approval when every line has its owner, else ownership assignment. */
export const flowStarted = defineRouter<ExpenseState, ExpenseMove, "allOwnersResolved", FlowFacts>(expenseMachine, {
  name: "FLOW_STARTED",
  from: ["pending"],
  routes: [{ when: "allOwnersResolved", event: "startOwnerApproval" }, { event: "startAssignOwnership" }],
  guards: { allOwnersResolved: (f) => f.allOwnersResolved },
});

/** Where owner approval ends, checked in order: a rejected line ends the expense, capital goes to review. */
export const allApprovalsTerminal = defineRouter<ExpenseState, ExpenseMove, "anyRejected" | "hasCapital", ApprovalFacts>(expenseMachine, {
  name: "ALL_APPROVALS_TERMINAL",
  from: ["owner_approval"],
  routes: [
    { when: "anyRejected", event: "rejectByOwners" },
    { when: "hasCapital", event: "openCapitalReview" },
    { event: "approveToQb" },
  ],
  guards: { anyRejected: (f) => f.anyRejected, hasCapital: (f) => f.hasCapital },
});

/** Where capital review ends: a line designated capital needs its depreciation cycle set first. */
export const capitalReviewSubmitted = defineRouter<ExpenseState, ExpenseMove, "hasCapitalItems", CapitalFacts>(expenseMachine, {
  name: "CAPITAL_REVIEW_SUBMITTED",
  from: ["capital_review"],
  routes: [{ when: "hasCapitalItems", event: "designateCapital" }, { event: "clearCapitalReview" }],
  guards: { hasCapitalItems: (f) => f.hasCapitalItems },
});
