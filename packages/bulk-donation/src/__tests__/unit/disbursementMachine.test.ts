/** The disbursement machine's whole table: every state, trigger and determination result, and the state each lands in. */
import { route } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import type { AccountDeterminationResult } from "../../lib/disbursement-processor";
import type { DisbursementEvent } from "../../workflows/disbursement.events";
import { DISBURSEMENT_STATES, TRIGGERS, accepts, disbursementMachine, type DisbursementState } from "../../workflows/disbursement.machine";

const SUCCEEDED: AccountDeterminationResult = {
  type: "PROCESS_SUCCEEDED",
  payload: { version: 1, orgId: "o", disbursementId: "d", disbursementDate: null, disbursementFrom: null, items: [] },
};
const UNRESOLVED: AccountDeterminationResult = { type: "ACCOUNT_UNRESOLVED", conflicts: [] };

type Trigger = DisbursementEvent["type"];
/** Where `trigger` lands a disbursement in `state`, or null when that state does not take it. */
function lands(state: DisbursementState, trigger: Trigger, result: AccountDeterminationResult): DisbursementState | null {
  return accepts(state, trigger) ? disbursementMachine.events[route(TRIGGERS[trigger], state, result)].to : null;
}

describe("the disbursement machine", () => {
  it.each<[DisbursementState, Trigger, DisbursementState | null, DisbursementState | null]>([
    ["awaiting_ownership", "OWNER_ASSIGNED", "completed", "on_hold"],
    ["awaiting_ownership", "HOLD_RESUBMITTED", null, null],
    ["on_hold", "OWNER_ASSIGNED", null, null],
    ["on_hold", "HOLD_RESUBMITTED", "completed", "on_hold"],
    ["completed", "OWNER_ASSIGNED", null, null],
    ["completed", "HOLD_RESUBMITTED", null, null],
  ])("%s on %s: %s when every gift has an account, %s when one has none", (state, trigger, resolved, unresolved) => {
    expect(lands(state, trigger, SUCCEEDED)).toBe(resolved);
    expect(lands(state, trigger, UNRESOLVED)).toBe(unresolved);
  });

  it("takes no trigger it does not name", () => {
    for (const state of DISBURSEMENT_STATES) expect(accepts(state, "ACCOUNT_UNRESOLVED")).toBe(false);
  });

  it("leaves completed by no event", () => {
    expect(Object.values(disbursementMachine.events).filter((e) => e.from.includes("completed"))).toEqual([]);
  });
});
