/**
 * The received-receipt machine on the lifecycle engine against the xstate machine it replaced,
 * exhaustively: every state by every old event, and both values of the one flag, whether the
 * receipt arrives with an unrecognized line, that picks its first state. No event had a guard.
 * `OLD_MACHINE` is the old definition's table, copied as data.
 */
import { startsOf, transitionsOf } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import { receivedReceiptStateEnum, type ReceivedReceiptState } from "../../db/schema";
import { canMove, initialReceiptState, receivedReceiptMachine, type ReceivedReceiptMove } from "../../workflows/received-receipt.machine";
import { assertWorkflowMappingTransition, initialReceiptState as oldInitialReceiptState, isWorkflowMappingTransitionLegal } from "../../workflows/workflow-mapping.machine";

type OldEvent = "PROCEED" | "PUSH_SUCCEEDED" | "PUSH_FAILED" | "RETRY" | "CLOSE_OUT";

const OLD_MACHINE: Record<ReceivedReceiptState, Partial<Record<OldEvent, ReceivedReceiptState>>> = {
  pending_review: { PROCEED: "applying" },
  applying: { PUSH_SUCCEEDED: "resolved", PUSH_FAILED: "apply_failed", RETRY: "applying" },
  apply_failed: { RETRY: "applying", CLOSE_OUT: "closed_by_hand" },
  resolved: {},
  closed_by_hand: {},
};

/** The engine event each old event became. */
const RENAMED: Record<OldEvent, ReceivedReceiptMove> = {
  PROCEED: "proceed",
  PUSH_SUCCEEDED: "pushSucceeded",
  PUSH_FAILED: "pushFailed",
  RETRY: "retry",
  CLOSE_OUT: "closeOut",
};
const OLD_EVENTS = Object.keys(RENAMED) as OldEvent[];
const PAIRS = receivedReceiptStateEnum.flatMap((state) => OLD_EVENTS.map((event) => ({ state, event })));

/** Where the engine leaves a receipt: the event's destination, or where it was when the engine refuses. */
const newNext = (state: ReceivedReceiptState, event: OldEvent) =>
  canMove(state, RENAMED[event]) ? receivedReceiptMachine.events[RENAMED[event]].to : state;

/** The one old edge that stays put. The engine has no such edge; retryApply handles it as a restart. */
const staysPut = (state: ReceivedReceiptState, event: OldEvent) => state === "applying" && event === "RETRY";

describe("received-receipt machine equivalence", () => {
  it("covers all 5 states and 5 events", () => {
    expect(PAIRS).toHaveLength(25);
  });

  it.each(PAIRS)("$state + $event lands where the xstate machine sent it", ({ state, event }) => {
    const legal = isWorkflowMappingTransitionLegal(state, event);
    expect(legal).toBe(OLD_MACHINE[state][event] !== undefined);
    if (legal) expect(assertWorkflowMappingTransition(state, event)).toBe(OLD_MACHINE[state][event]);
  });

  it.each(PAIRS)("$state + $event lands where the old table says, and is refused only where it was", ({ state, event }) => {
    expect(newNext(state, event)).toBe(OLD_MACHINE[state][event] ?? state);
    expect(canMove(state, RENAMED[event])).toBe(OLD_MACHINE[state][event] !== undefined && !staysPut(state, event));
  });

  it.each([true, false])("a receipt arriving with an unrecognized line: %s starts where the old machine put it", (hasUnrecognized) => {
    expect(initialReceiptState(hasUnrecognized)).toBe(hasUnrecognized ? "pending_review" : "applying");
    expect(initialReceiptState(hasUnrecognized)).toBe(oldInitialReceiptState(hasUnrecognized));
    expect(startsOf(receivedReceiptMachine)).toContain(initialReceiptState(hasUnrecognized));
  });

  it("has exactly the old machine's edges, less the one that stays put", () => {
    const oldEdges = PAIRS.filter(({ state, event }) => OLD_MACHINE[state][event] && !staysPut(state, event)).map(({ state, event }) => `${state} -> ${OLD_MACHINE[state][event]}`);
    const newEdges = transitionsOf(receivedReceiptMachine).filter((t) => t.from !== "∅").map((t) => `${t.from} -> ${t.to}`);
    expect(newEdges.sort()).toEqual(oldEdges.sort());
  });
});
