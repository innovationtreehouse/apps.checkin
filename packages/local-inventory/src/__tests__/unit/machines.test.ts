/**
 * The two inventory machines on the lifecycle engine, exhaustively: every state by every event,
 * against the table each must have. No event has a guard.
 */
import { startsOf, transitionsOf } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import { InventoryMergeConflictStatus, InventoryProvisionalItemStatus } from "../../lib/db/schema";
import { canMove } from "../../workflows/engine";
import { mergeConflictMachine } from "../../workflows/merge-conflict.machine";
import { provisionalItemMachine, type ProvisionalItemMove } from "../../workflows/provisional-item.machine";

const PROVISIONAL: Record<InventoryProvisionalItemStatus, Partial<Record<ProvisionalItemMove, InventoryProvisionalItemStatus>>> = {
  pending: { approve: "approved", reject: "rejected", mapToExisting: "mapped_to_existing" },
  approved: {},
  rejected: {},
  mapped_to_existing: {},
};
const CONFLICT: Record<InventoryMergeConflictStatus, { resolve?: InventoryMergeConflictStatus }> = {
  pending: { resolve: "resolved" },
  resolved: {},
};

describe("provisional item machine", () => {
  const events = ["approve", "reject", "mapToExisting"] as const;
  const pairs = Object.values(InventoryProvisionalItemStatus).flatMap((state) => events.map((event) => ({ state, event })));

  it.each(pairs)("$state + $event", ({ state, event }) => {
    const to = canMove(provisionalItemMachine, state, event) ? provisionalItemMachine.events[event].to : undefined;
    expect(to).toBe(PROVISIONAL[state][event]);
  });

  it("starts pending and has three edges", () => {
    expect(startsOf(provisionalItemMachine)).toEqual(["pending"]);
    expect(transitionsOf(provisionalItemMachine).filter((t) => t.from !== "∅")).toHaveLength(3);
  });
});

describe("merge conflict machine", () => {
  it.each(Object.values(InventoryMergeConflictStatus))("%s + resolve", (state) => {
    const to = canMove(mergeConflictMachine, state, "resolve") ? mergeConflictMachine.events.resolve.to : undefined;
    expect(to).toBe(CONFLICT[state].resolve);
  });

  it("starts pending and has one edge", () => {
    expect(startsOf(mergeConflictMachine)).toEqual(["pending"]);
    expect(transitionsOf(mergeConflictMachine).filter((t) => t.from !== "∅")).toHaveLength(1);
  });
});
