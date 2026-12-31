import { routedEvents, routerSpec, transitionsOf, type MachineSpec } from "@checkin/lifecycle";
import { DISBURSEMENT_STATES, TRIGGERS, disbursementMachine } from "./disbursement.machine";

const routers = Object.values(TRIGGERS);
const routed: ReadonlySet<string> = new Set(routers.flatMap((router) => [...routedEvents(router)]));

/** The disbursement machine's review artifact. Every move is drawn through its trigger's choice point, not as an edge of its own. */
export const DISBURSEMENT_SPEC: MachineSpec = {
  name: "disbursement",
  title: "Disbursement (DisbursementSnapshot.state)",
  transitions: transitionsOf(disbursementMachine).filter((t) => !routed.has(t.event)),
  allStates: ["∅", ...DISBURSEMENT_STATES],
  initials: ["∅"],
  accepting: ["completed"],
  origins: ["∅"],
  routers: routers.map((router) => routerSpec(router)),
  origin: {
    source: "packages/bulk-donation/src/workflows/disbursement.artifacts.ts",
    regenerate: "npm run generate:lifecycle-artifacts -w @checkin/bulk-donation",
    driftTest: "packages/bulk-donation/src/__tests__/unit/lifecycleArtifacts.test.ts",
  },
};
