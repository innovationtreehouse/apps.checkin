import { routedEvents, routerSpec, transitionsOf, type MachineSpec } from "@checkin/lifecycle";
import { EXPENSE_STATES, FINAL_STATES, expenseMachine } from "./expense.machine";
import { allApprovalsTerminal, capitalReviewSubmitted, flowStarted } from "./expense.routing";

const routed: ReadonlySet<string> = new Set([...routedEvents(flowStarted), ...routedEvents(allApprovalsTerminal), ...routedEvents(capitalReviewSubmitted)]);

/**
 * The expense machine's review artifact. The events its three routers pick among are drawn through
 * their choice points, not as edges of their own.
 */
export const EXPENSE_SPEC: MachineSpec = {
  name: "expense",
  title: "Expense (Expense.state)",
  transitions: transitionsOf(expenseMachine).filter((t) => !routed.has(t.event)),
  allStates: ["∅", ...EXPENSE_STATES],
  initials: ["∅"],
  accepting: [...FINAL_STATES],
  origins: ["∅"],
  routers: [routerSpec(flowStarted), routerSpec(allApprovalsTerminal), routerSpec(capitalReviewSubmitted)],
  origin: {
    source: "packages/expense/src/workflows/expense.artifacts.ts",
    regenerate: "npm run generate:lifecycle-artifacts -w @checkin/expense",
    driftTest: "packages/expense/src/__tests__/unit/lifecycleArtifacts.test.ts",
  },
};
