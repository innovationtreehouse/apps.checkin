/** What the catalog's four machines share: their engine types, their log row, and the question a service asks before it opens a transaction. */
import type * as lifecycle from "@checkin/lifecycle";
import type { Tx } from "../db";
import type { WorkflowType } from "../db/schema";
import type { Prisma } from "../generated/prisma/client";
import { recordTransition } from "../services/orgEventService";

/** What a caller adds to a move's row in the transition log; the engine gives the states and the reviewer. */
export interface MoveRecord {
  orgId: string;
  note?: string;
}

/** The catalog client as the engine sees it. The actor is the reviewer's user id. */
export type CatalogEngine = { typeMap: Prisma.TypeMap; tx: Tx; actor: number; audit: never; record: MoveRecord };

/** Writes a move's row in the transition log, as `workflowType`. */
export function logAs(workflowType: WorkflowType): lifecycle.AuditWriter<CatalogEngine> {
  return async (tx, move) => {
    if (typeof move.entity !== "number") throw new Error(`A ${workflowType} is keyed by its integer id, not ${move.entity}.`);
    if (!move.record || move.from === null || move.to === null) throw new Error(`A ${workflowType}'s ${move.event} needs its caller's record and both its states.`);
    await recordTransition(tx, workflowType, move.entity, move.record.orgId, move.from, move.to, move.actor, move.record.note);
  };
}

/** Whether a row of `machine` in `state` can take `event`. */
export function canMove<E extends string>(machine: { readonly events: { readonly [Name in E]: { readonly from: readonly string[] } } }, state: string, event: NoInfer<E>): boolean {
  return machine.events[event].from.includes(state);
}
