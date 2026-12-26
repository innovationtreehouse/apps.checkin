/**
 * The received-receipt machine on `@checkin/lifecycle`'s engine: a receipt from catalog mapping
 * through its push to the money and inventory sides. `apply` moves a receipt by one of these
 * events, scoped to its organisation.
 *
 * A receipt whose lines are all settled on arrival is created `applying` and skips mapping.
 */
import type * as lifecycle from "@checkin/lifecycle";
import type { Equal, Expect } from "@checkin/lifecycle";
import type { $Enums, Prisma } from "../generated/prisma/client";
import type { Tx } from "../db";
import { receivedReceiptStateEnum, type ReceivedReceiptState, type WorkflowAuditEventType } from "../db/schema";
import { insertAuditEvent } from "../lib/audit";
import { isLineSettled, type CountedLine } from "../lib/stock-count";

/** Who moved a receipt; both null for the system. */
export interface MoveActor {
  actorUserId: number | null;
  actorUsername: string | null;
}

/** A receipt move's audit row, as its caller words it; the engine fills in the states it left and entered. */
export interface MoveAudit {
  orgId: string;
  eventType: WorkflowAuditEventType;
  details?: string;
}

export type ReceivedReceiptEngine = { typeMap: Prisma.TypeMap; tx: Tx; actor: MoveActor; audit: never; record: MoveAudit };

async function writeMoveAudit(tx: Tx, move: lifecycle.Move<ReceivedReceiptEngine>): Promise<void> {
  if (typeof move.entity !== "number") throw new Error(`A received receipt is keyed by its integer id, not ${move.entity}.`);
  if (!move.record) throw new Error(`A received receipt's ${move.event} needs its caller's audit row.`);
  await insertAuditEvent(tx, { ...move.record, ...move.actor, receivedReceiptId: move.entity, fromState: move.from, toState: move.to });
}

const declaration = {
  model: "ReceivedReceipt",
  column: "state",
  key: ["id"],
  scope: "orgId",
  states: receivedReceiptStateEnum,
  create: { to: ["pending_review", "applying"], actor: "system" },
  events: {
    proceed:       { from: ["pending_review"], to: "applying", actor: "manager" },
    pushSucceeded: { from: ["applying"], to: "resolved", actor: "system" },
    pushFailed:    { from: ["applying"], to: "apply_failed", actor: "system" },
    // A retry of a receipt left `applying` moves nothing: retryApply writes its audit row itself.
    retry:         { from: ["apply_failed"], to: "applying", actor: "manager" },
    closeOut:      { from: ["apply_failed"], to: "closed_by_hand", actor: "manager" },
  },
} as const;

export type ReceivedReceiptMove = keyof typeof declaration.events;

export const receivedReceiptMachine: lifecycle.Machine<ReceivedReceiptEngine, "ReceivedReceipt", ReceivedReceiptState, ReceivedReceiptMove, never, "state", "id", "orgId"> = {
  ...declaration,
  audit: writeMoveAudit,
};

export type _StatesAreTheEnum = Expect<Equal<(typeof declaration.states)[number], $Enums.ReceivedReceiptState>>;

/** The final states: a receipt never leaves them. */
export const FINAL_STATES = ["resolved", "closed_by_hand"] as const satisfies readonly ReceivedReceiptState[];

/** Whether a receipt in `state` can take `event`. */
export function canMove(state: string, event: ReceivedReceiptMove): boolean {
  return receivedReceiptMachine.events[event].from.some((from) => from === state);
}

/** Where a receipt starts: in mapping while any line is unsettled, else straight to apply. */
export function initialReceiptState(hasUnsettled: boolean): ReceivedReceiptState {
  return hasUnsettled ? "pending_review" : "applying";
}

/** Whether every line is settled, so the receipt can go to apply. `quantities` are the receipt's, by receiptLineItemId. */
export function areAllLinesResolved(lineStatuses: (CountedLine & { receiptLineItemId: number })[], quantities: Map<number, number>): boolean {
  return lineStatuses.every((ls) => isLineSettled(ls, quantities.get(ls.receiptLineItemId)));
}
