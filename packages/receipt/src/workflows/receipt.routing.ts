import { defineRouter } from "@checkin/lifecycle";
import { receiptGuards, type ReceiptMachineContext } from "./receipt.guards";
import { receiptMachine } from "./receipt.machine";

/** The intake checks, in priority order: the first whose guard holds picks the receipt's next event. */
export const runPipeline = defineRouter<(typeof receiptMachine.states)[number], keyof typeof receiptMachine.events, keyof typeof receiptGuards, ReceiptMachineContext>(
  receiptMachine,
  {
    name: "RUN_PIPELINE",
    from: ["uploaded", "flow_error"],
    routes: [
      { when: "detailsMissing", event: "routeToSubmitter" },
      { when: "isDuplicate", event: "flagDuplicate" },
      { when: "mathInvalid", event: "failValidation" },
      { when: "needsSubmitterReview", event: "routeToSubmitter" },
      { when: "needsFinancialReview", event: "routeToFinance" },
      { event: "finalize" },
    ],
    guards: receiptGuards,
  },
);
