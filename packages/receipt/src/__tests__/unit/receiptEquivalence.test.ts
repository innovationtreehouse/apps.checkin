/**
 * The receipt machine on the lifecycle engine against the xstate machine it
 * replaced, exhaustively: every state, every old event, and every combination of
 * the nine context flags (512). `OLD_MACHINE` is the old definition's table,
 * copied as data: the old machine's events, and for `RUN_PIPELINE` its guards in
 * order.
 */
import { route, transitionsOf } from "@checkin/lifecycle";
import type { ReceiptState } from "@checkin/receipt-types";
import { describe, expect, it } from "vitest";
import { receiptGuards, type ReceiptMachineContext } from "../../workflows/receipt.guards";
import { RECEIPT_STATES, receiptMachine, type ReceiptEvent } from "../../workflows/receipt.machine";
import { runPipeline } from "../../workflows/receipt.routing";
import { resolveNextState } from "../../workflows/receipt.invariants";

type OldEvent =
  | "RUN_PIPELINE"
  | "DUPLICATE_CLEARED"
  | "RESUBMIT"
  | "FINANCIAL_APPROVED"
  | "SUBMITTER_CONFIRMED"
  | "SUBMITTER_DISCARDED"
  | "OCR_RETRY"
  | "OCR_STARTED"
  | "OCR_SUCCEEDED"
  | "OCR_FAILED"
  | "OCR_DELAYED"
  | "DISCARD"
  | "REJECT";

type Guard = keyof typeof receiptGuards;
type Target = ReceiptState | readonly { guard?: Guard; target: ReceiptState }[];

const PIPELINE: Target = [
  { guard: "detailsMissing", target: "submitter_review" },
  { guard: "isDuplicate", target: "duplicate_flagged" },
  { guard: "mathInvalid", target: "validation_failed" },
  { guard: "needsSubmitterReview", target: "submitter_review" },
  { guard: "needsFinancialReview", target: "financial_review" },
  { target: "receipt_finalized" },
];
const ENDS = { DISCARD: "discarded", REJECT: "rejected" } as const;

const OLD_MACHINE: Record<ReceiptState, Partial<Record<OldEvent, Target>>> = {
  uploaded: { RUN_PIPELINE: PIPELINE, ...ENDS },
  ocr_queued: { OCR_STARTED: "auto_upload", ...ENDS },
  auto_upload: { OCR_SUCCEEDED: "uploaded", OCR_FAILED: "ocr_failed", OCR_DELAYED: "ocr_queued", ...ENDS },
  ocr_failed: { OCR_RETRY: "ocr_queued", RESUBMIT: "uploaded", ...ENDS },
  duplicate_flagged: { DUPLICATE_CLEARED: "uploaded", ...ENDS },
  validation_failed: { RESUBMIT: "uploaded", ...ENDS },
  submitter_review: { SUBMITTER_CONFIRMED: "uploaded", SUBMITTER_DISCARDED: "discarded", ...ENDS },
  financial_review: { FINANCIAL_APPROVED: "uploaded", ...ENDS },
  flow_error: { RUN_PIPELINE: PIPELINE, ...ENDS },
  receipt_finalized: {},
  discarded: {},
  rejected: {},
};

/** Where the old machine sent a receipt; an event it did not handle left the state as it was. */
function oldNext(state: ReceiptState, event: OldEvent, context: ReceiptMachineContext): ReceiptState {
  const target = OLD_MACHINE[state][event];
  if (target === undefined) return state;
  if (typeof target === "string") return target;
  const picked = target.find((t) => t.guard === undefined || receiptGuards[t.guard](context));
  if (!picked) throw new Error("the pipeline has a fallback");
  return picked.target;
}

/** The engine event each old event became; `RUN_PIPELINE` is the router. */
const RENAMED: Record<Exclude<OldEvent, "RUN_PIPELINE">, ReceiptEvent> = {
  DUPLICATE_CLEARED: "clearDuplicate",
  RESUBMIT: "resubmit",
  FINANCIAL_APPROVED: "approveFinancial",
  SUBMITTER_CONFIRMED: "confirmBySubmitter",
  SUBMITTER_DISCARDED: "discardBySubmitter",
  OCR_RETRY: "retryOcr",
  OCR_STARTED: "startOcr",
  OCR_SUCCEEDED: "ocrSucceeded",
  OCR_FAILED: "ocrFailed",
  OCR_DELAYED: "delayOcr",
  DISCARD: "discard",
  REJECT: "reject",
};

/** Where the engine sends a receipt: the event's destination when the state is one it leaves from, else nowhere. */
function newNext(state: ReceiptState, event: OldEvent, context: ReceiptMachineContext): ReceiptState {
  if (event === "RUN_PIPELINE") {
    if (!runPipeline.from.includes(state)) return state;
    return receiptMachine.events[route(runPipeline, state, context)].to;
  }
  const spec = receiptMachine.events[RENAMED[event]];
  return spec.from.includes(state) ? spec.to : state;
}

const OLD_EVENTS = ["RUN_PIPELINE", ...Object.keys(RENAMED)] as OldEvent[];
const FLAGS = [
  "detailsMissing",
  "isDuplicate",
  "mathValid",
  "needsReimbursement",
  "cameByEmail",
  "readByOcr",
  "submitterReviewed",
  "financialApproved",
  "needsFinancialReview",
] as const satisfies readonly (keyof ReceiptMachineContext)[];

const contexts: ReceiptMachineContext[] = Array.from({ length: 1 << FLAGS.length }, (_, mask) => {
  const entries = FLAGS.map((flag, bit): [string, boolean] => [flag, (mask & (1 << bit)) !== 0]);
  return Object.fromEntries(entries) as ReceiptMachineContext;
});

describe("receipt machine equivalence", () => {
  it("covers 512 contexts for each of the 12 states and 13 events", () => {
    expect(contexts).toHaveLength(512);
    expect(RECEIPT_STATES).toHaveLength(12);
    expect(OLD_EVENTS).toHaveLength(13);
  });

  it("the copied table is the old xstate machine", () => {
    for (const state of RECEIPT_STATES) {
      for (const event of OLD_EVENTS) {
        for (const context of contexts) {
          expect(oldNext(state, event, context), `${state} ${event} ${JSON.stringify(context)}`).toBe(resolveNextState(state, { type: event }, context));
        }
      }
    }
  });

  it("route plus the event's destination is where the old machine went", () => {
    for (const state of RECEIPT_STATES) {
      for (const event of OLD_EVENTS) {
        for (const context of contexts) {
          expect(newNext(state, event, context), `${state} ${event} ${JSON.stringify(context)}`).toBe(oldNext(state, event, context));
        }
      }
    }
  });

  it("adds only the moves the sweeps and the failed flow already made", () => {
    const edge = (from: string, to: string) => `${from} -> ${to}`;
    const oldEdges = new Set(
      RECEIPT_STATES.flatMap((state) =>
        Object.values(OLD_MACHINE[state]).flatMap((target) => (typeof target === "string" ? [target] : target.map((t) => t.target))).map((to) => edge(state, to)),
      ),
    );
    const newEdges = new Set(transitionsOf(receiptMachine).filter((t) => t.from !== "∅").map((t) => edge(t.from, t.to)));
    expect([...newEdges].filter((e) => !oldEdges.has(e))).toEqual([edge("uploaded", "flow_error")]);
    expect([...oldEdges].filter((e) => !newEdges.has(e))).toEqual([]);
    expect(receiptMachine.events.ocrInterrupted).toMatchObject({ from: ["auto_upload"], to: "ocr_failed" });
  });
});
