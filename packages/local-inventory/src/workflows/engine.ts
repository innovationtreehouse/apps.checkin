/** What the package's two machines share: the client's types, and the provisional item log as their audit trail. */
import type * as lifecycle from "@checkin/lifecycle";
import type { Prisma } from "../generated/prisma/client";
import type { Tx } from "../lib/db/index";

/** Who made a move; both null for the system. */
export interface MoveActor {
  performedBy: number | null;
  performedByUsername: string | null;
}

/** A move's log row, as its caller words it. */
export type MoveLog = Omit<Prisma.ProvisionalItemLogUncheckedCreateInput, "id" | keyof MoveActor>;

export type InventoryEngine = { typeMap: Prisma.TypeMap; tx: Tx; actor: MoveActor; audit: never; record: MoveLog };

export const SYSTEM: MoveActor = { performedBy: null, performedByUsername: null };

export async function writeMoveLog(tx: Tx, move: lifecycle.Move<InventoryEngine>): Promise<void> {
  if (!move.record) throw new Error(`${move.model}'s ${move.event} needs its caller's log row.`);
  await tx.provisionalItemLog.create({ data: { ...move.record, ...move.actor } });
}

/** Whether a row in `state` can take `event`. */
export function canMove<E extends string>(machine: { readonly events: { readonly [Name in E]: lifecycle.EventSpec<string> } }, state: string, event: E): boolean {
  return machine.events[event].from.includes(state);
}
