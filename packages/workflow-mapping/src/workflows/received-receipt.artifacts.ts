import { transitionsOf, type MachineSpec } from "@checkin/lifecycle";
import { receivedReceiptStateEnum } from "../db/schema";
import { FINAL_STATES, receivedReceiptMachine } from "./received-receipt.machine";

/** The received-receipt machine's review artifact. */
export const RECEIVED_RECEIPT_SPEC: MachineSpec = {
  name: "workflow-mapping",
  title: "Workflow mapping (ReceivedReceipt.state)",
  transitions: transitionsOf(receivedReceiptMachine),
  allStates: ["∅", ...receivedReceiptStateEnum],
  initials: ["∅"],
  accepting: [...FINAL_STATES],
  origins: ["∅"],
  origin: {
    source: "packages/workflow-mapping/src/workflows/received-receipt.artifacts.ts",
    regenerate: "npm run generate:lifecycle-artifacts -w @checkin/workflow-mapping",
    driftTest: "packages/workflow-mapping/src/__tests__/unit/lifecycleArtifacts.test.ts",
  },
};
