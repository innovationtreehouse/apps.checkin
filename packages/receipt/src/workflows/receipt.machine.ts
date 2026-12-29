/**
 * The receipt machine on `@checkin/lifecycle`'s engine. `apply` moves a receipt's
 * details row by one of these events, scoped to its organisation, and compare-and-sets
 * the enum column `stage`. The choice `RUN_PIPELINE` makes among five destinations is the
 * router in `receipt.routing.ts`.
 */
import * as lifecycle from "@checkin/lifecycle";
import type { Equal, Expect } from "@checkin/lifecycle";
import type { ReceiptState } from "@checkin/receipt-types";
import type { $Enums, Prisma } from "../generated/prisma/client";
import type { Tx } from "../db";
import type { Actor, AuditEntry } from "../repositories/receipt";

/** The receipt client as the engine sees it. A receipt's moves word their own audit rows. */
export type ReceiptEngine = { typeMap: Prisma.TypeMap; tx: Tx; actor: Actor | null; audit: never; record: AuditEntry };

/** Every state, in the machine's order. */
export const RECEIPT_STATES = [
  "uploaded",
  "ocr_queued",
  "auto_upload",
  "ocr_failed",
  "duplicate_flagged",
  "validation_failed",
  "submitter_review",
  "financial_review",
  "flow_error",
  "receipt_finalized",
  "discarded",
  "rejected",
] as const satisfies readonly ReceiptState[];

export type _StatesAreTheEnum = Expect<Equal<(typeof RECEIPT_STATES)[number], $Enums.ReceiptState>>;
export type _StatesAreTheSharedType = Expect<Equal<(typeof RECEIPT_STATES)[number], ReceiptState>>;

/** The states a receipt can still leave by being discarded or rejected. */
const OPEN = [
  "uploaded",
  "ocr_queued",
  "auto_upload",
  "ocr_failed",
  "duplicate_flagged",
  "validation_failed",
  "submitter_review",
  "financial_review",
  "flow_error",
] as const satisfies readonly ReceiptState[];

const PIPELINE = ["uploaded", "flow_error"] as const satisfies readonly ReceiptState[];

/** The states a new receipt starts in: `uploaded` with its details typed, `ocr_queued` to be read. */
export type ReceiptStart = Extract<ReceiptState, "uploaded" | "ocr_queued">;

const isReceiptEvent = (event: string): event is ReceiptEvent => event in declaration.events;

/** Writes a move's audit row: the caller's wording, or the event and the states it left and entered. */
async function writeReceiptAudit(tx: Tx, move: lifecycle.Move<ReceiptEngine>): Promise<void> {
  if (typeof move.entity !== "string") throw new Error(`A receipt is keyed by its string id, not ${move.entity}.`);
  let entry: AuditEntry | undefined = move.record;
  if (!entry) {
    if (!isReceiptEvent(move.event)) throw new Error(`The receipt machine has no event "${move.event}".`);
    entry = { action: move.event, fieldChanged: "state", valueBefore: move.from, valueAfter: move.to };
  }
  await tx.receiptAuditLog.create({ data: { receiptId: move.entity, userId: move.actor?.id ?? null, username: move.actor?.name ?? null, ...entry } });
}

const declaration = {
  model: "ReceiptDetail",
  column: "stage",
  key: ["id"],
  scope: "orgId",
  states: RECEIPT_STATES,
  create: { to: ["uploaded", "ocr_queued"], actor: "submitter" },
  events: {
    // RUN_PIPELINE's destinations; the router picks one.
    routeToSubmitter:   { from: PIPELINE, to: "submitter_review", actor: "system" },
    flagDuplicate:      { from: PIPELINE, to: "duplicate_flagged", actor: "system" },
    failValidation:     { from: PIPELINE, to: "validation_failed", actor: "system" },
    routeToFinance:     { from: PIPELINE, to: "financial_review", actor: "system" },
    finalize:           { from: PIPELINE, to: "receipt_finalized", actor: "system" },
    // The checks threw. A receipt already in flow_error stays there and the flow audits the failure itself.
    failFlow:           { from: ["uploaded"], to: "flow_error", actor: "system" },
    // The stuck sweep: a receipt whose checks never ran.
    uploadStalled:      { from: ["uploaded"], to: "flow_error", actor: "system" },

    startOcr:           { from: ["ocr_queued"], to: "auto_upload", actor: "system" },
    ocrSucceeded:       { from: ["auto_upload"], to: "uploaded", actor: "system" },
    ocrFailed:          { from: ["auto_upload"], to: "ocr_failed", actor: "system" },
    // The reader's daily allowance is used up: the receipt waits for a later reading.
    delayOcr:           { from: ["auto_upload"], to: "ocr_queued", actor: "system" },
    // The sweep: a reading whose process died.
    ocrInterrupted:     { from: ["auto_upload"], to: "ocr_failed", actor: "system" },
    retryOcr:           { from: ["ocr_failed"], to: "ocr_queued", actor: "submitter" },

    resubmit:           { from: ["ocr_failed", "validation_failed"], to: "uploaded", actor: "submitter" },
    clearDuplicate:     { from: ["duplicate_flagged"], to: "uploaded", actor: "finance" },
    confirmBySubmitter: { from: ["submitter_review"], to: "uploaded", actor: "submitter" },
    discardBySubmitter: { from: ["submitter_review"], to: "discarded", actor: "submitter" },
    approveFinancial:   { from: ["financial_review"], to: "uploaded", actor: "finance" },

    discard:            { from: OPEN, to: "discarded", actor: "submitter" },
    reject:             { from: OPEN, to: "rejected", actor: "finance" },
  },
} as const;

export type ReceiptEvent = keyof typeof declaration.events;

export const receiptMachine: lifecycle.Machine<ReceiptEngine, "ReceiptDetail", ReceiptState, ReceiptEvent, never, "stage", "id", "orgId"> = {
  ...declaration,
  audit: writeReceiptAudit,
};

/** The receipt's state, read from a stored value; null for a value the machine does not name. */
export function receiptState(value: string): ReceiptState | null {
  return RECEIPT_STATES.find((state) => state === value) ?? null;
}
