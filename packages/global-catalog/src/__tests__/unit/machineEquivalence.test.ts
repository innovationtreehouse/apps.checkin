/**
 * The catalog's machines on the lifecycle engine against the xstate machines they replaced,
 * exhaustively: every state by every event. `old` is each old definition's table, copied as data.
 * Two old events had a guard. A provisional's APPROVE needed a category and a subcategory, which
 * the approve command checks; a conflict's RESOLVE carried the answer that named its destination,
 * and each answer is now an event.
 */
import { stepTransitionsOf, transitionsOf } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import { conflictResolutionEnum } from "../../db/schema";
import { ANSWERS, conflictResolutionMachine } from "../../workflows/conflict-resolution.machine";
import { conversionChallengeMachine } from "../../workflows/conversion-challenge.machine";
import { canMove } from "../../workflows/engine";
import { itemReferenceProposalMachine } from "../../workflows/item-reference-proposal.machine";
import { provisionalProposalMachine } from "../../workflows/provisional-proposal.machine";

type Events = Record<string, { readonly from: readonly string[]; readonly to: string }>;
type Case = {
  name: string;
  machine: { readonly states: readonly string[]; readonly events: Events };
  edges: readonly { from: string; to: string }[];
  old: Record<string, Record<string, string>>;
};

const CASES: Case[] = [
  {
    name: "item-reference proposal",
    machine: itemReferenceProposalMachine,
    edges: transitionsOf(itemReferenceProposalMachine),
    old: { pending: { approve: "approved", reject: "rejected", supersede: "superseded" }, approved: {}, rejected: {}, superseded: {} },
  },
  {
    name: "provisional proposal",
    machine: provisionalProposalMachine,
    edges: transitionsOf(provisionalProposalMachine),
    old: { pending: { approve: "approved", reject: "rejected", mapToExisting: "mapped_to_existing" }, approved: {}, rejected: {}, mapped_to_existing: {} },
  },
  {
    name: "conversion challenge",
    machine: conversionChallengeMachine,
    edges: transitionsOf(conversionChallengeMachine),
    old: { pending: { accept: "accepted", reject: "rejected" }, accepted: {}, rejected: {} },
  },
  {
    name: "conflict resolution",
    machine: conflictResolutionMachine,
    edges: stepTransitionsOf(conflictResolutionMachine),
    old: { open: { keepExisting: "keep_existing", useProposed: "use_proposed" }, keep_existing: {}, use_proposed: {} },
  },
];

describe.each(CASES)("$name machine equivalence", ({ machine, edges, old }) => {
  const events = Object.keys(machine.events);
  const pairs = machine.states.flatMap((state) => events.map((event) => ({ state, event })));

  it("names the old machine's states and events", () => {
    expect([...machine.states].sort()).toEqual(Object.keys(old).sort());
    expect(events.sort()).toEqual([...new Set(Object.values(old).flatMap(Object.keys))].sort());
  });

  it.each(pairs)("$state + $event lands where the old table says, and is refused only where it was", ({ state, event }) => {
    expect(canMove(machine, state, event) ? machine.events[event].to : undefined).toBe(old[state][event]);
  });

  it("has exactly the old machine's edges, and one start", () => {
    const oldEdges = Object.entries(old).flatMap(([from, on]) => Object.values(on).map((to) => `${from} -> ${to}`));
    expect(edges.filter((t) => t.from !== "∅").map((t) => `${t.from} -> ${t.to}`).sort()).toEqual(oldEdges.sort());
    expect(edges.filter((t) => t.from === "∅").map((t) => t.to)).toEqual([Object.keys(old)[0]]);
  });

  it("refuses a state the machine does not name", () => {
    for (const event of events) expect(canMove(machine, "nonexistent", event)).toBe(false);
  });
});

describe("a conflict's state", () => {
  it("is open until resolvedAt is set, and its resolution after that", () => {
    expect(conflictResolutionMachine.classify({ resolvedAt: null, resolution: null })).toBe("open");
    for (const resolution of conflictResolutionEnum) {
      expect(conflictResolutionMachine.classify({ resolvedAt: new Date(), resolution })).toBe(resolution);
      expect(conflictResolutionMachine.events[ANSWERS[resolution]].to).toBe(resolution);
    }
  });

  it("is none of the machine's when resolvedAt is set with no resolution", () => {
    expect(conflictResolutionMachine.classify({ resolvedAt: new Date(), resolution: null })).toBeNull();
  });

  it.each(conflictResolutionEnum)("the step that answers %s writes the columns that classify as it", (resolution) => {
    const written = conflictResolutionMachine.steps[ANSWERS[resolution]].data(new Date());
    expect(written).toEqual({ resolvedAt: expect.any(Date), resolution });
  });
});
