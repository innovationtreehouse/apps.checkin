/** An event reaching a disbursement that has moved on: a repeated allocation is absorbed, anything else out of turn is refused. */
import { describe, expect, it, vi } from "vitest";
import type { DbOrTx } from "../../db";
import type { DisbursementEvent } from "../../workflows/disbursement.events";
import { runDisbursementCycleTx } from "../../workflows/disbursement.actor";

const ALLOCATED: DisbursementEvent = { type: "OWNER_ASSIGNED", allReady: true };

/** A transaction that can only take the lock and read these rows, so any write throws. */
function readOnlyTx(rows: { completed?: boolean; state?: string }): DbOrTx {
  const tx = {
    $executeRaw: vi.fn(async () => 0),
    disbursementEvent: { findFirst: async () => (rows.completed ? { id: 1 } : null) },
    disbursementSnapshot: { findFirst: async () => (rows.state ? { state: rows.state, context: "{}", version: 0 } : null) },
  };
  return tx as unknown as DbOrTx;
}
const send = (rows: Parameters<typeof readOnlyTx>[0], event: DisbursementEvent) => runDisbursementCycleTx(readOnlyTx(rows), "org-1", "d1", event);

describe("an event for a disbursement that has moved on", () => {
  it("absorbs a repeated allocation of a held disbursement, writing nothing", async () => {
    await expect(send({ state: "on_hold" }, ALLOCATED)).resolves.toBeUndefined();
  });

  it.each<[string, DisbursementEvent]>([
    ["a repeated allocation", ALLOCATED],
    ["a resubmit", { type: "HOLD_RESUBMITTED" }],
  ])("absorbs %s of a completed disbursement, writing nothing", async (_which, event) => {
    await expect(send({ completed: true }, event)).resolves.toBeUndefined();
  });

  it("refuses a resubmit of a disbursement still waiting for owners", async () => {
    await expect(send({ state: "awaiting_ownership" }, { type: "HOLD_RESUBMITTED" })).rejects.toThrow(/Cannot apply 'HOLD_RESUBMITTED' in state 'awaiting_ownership'/);
    await expect(send({}, { type: "HOLD_RESUBMITTED" })).rejects.toThrow(/Cannot apply 'HOLD_RESUBMITTED' in state 'awaiting_ownership'/);
  });

  it("refuses any other event the held state cannot take", async () => {
    const unknown = { type: "ACCOUNT_UNRESOLVED" } as unknown as DisbursementEvent;
    await expect(send({ state: "on_hold" }, unknown)).rejects.toThrow(/Cannot apply 'ACCOUNT_UNRESOLVED' in state 'on_hold'/);
  });
});
