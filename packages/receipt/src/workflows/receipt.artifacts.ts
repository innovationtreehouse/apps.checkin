import { routedEvents, routerSpec, transitionsOf, type MachineSpec } from "@checkin/lifecycle";
import { RECEIPT_STATES, receiptMachine } from "./receipt.machine";
import { runPipeline } from "./receipt.routing";

const routed: ReadonlySet<string> = routedEvents(runPipeline);

/**
 * The receipt machine's review artifact. The events `RUN_PIPELINE` picks among are drawn through
 * its choice points, not as edges of their own. A receipt is created in `uploaded`, or in
 * `ocr_queued` to be read.
 */
export const RECEIPT_SPEC: MachineSpec = {
  name: "receipt",
  title: "Receipt (ReceiptDetail.state)",
  transitions: [
    ...transitionsOf(receiptMachine).filter((t) => !routed.has(t.event)),
    { from: "∅", to: "ocr_queued", event: "create", actor: "submitter", guardSite: "insertReceipt" },
  ],
  allStates: ["∅", ...RECEIPT_STATES],
  initials: ["∅"],
  accepting: ["receipt_finalized", "discarded", "rejected"],
  origins: ["∅"],
  routers: [routerSpec(runPipeline)],
  origin: {
    source: "packages/receipt/src/workflows/receipt.artifacts.ts",
    regenerate: "npm run generate:lifecycle-artifacts -w @checkin/receipt",
    driftTest: "packages/receipt/src/__tests__/unit/lifecycleArtifacts.test.ts",
  },
};
