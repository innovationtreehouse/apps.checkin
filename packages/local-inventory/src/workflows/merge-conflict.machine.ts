/**
 * The merge conflict machine on `@checkin/lifecycle`'s engine: a unit mismatch between a provisional's
 * stock and the real item's waits for a manager, who settles it once. `apply` moves a conflict, scoped
 * to its organisation.
 */
import type * as lifecycle from "@checkin/lifecycle";
import type { Equal, Expect } from "@checkin/lifecycle";
import type { InventoryMergeConflictStatus } from "../lib/db/schema";
import { writeMoveLog, type InventoryEngine } from "./engine";

const declaration = {
  model: "InventoryMergeConflict",
  key: ["id"],
  scope: "orgId",
  states: ["pending", "resolved"],
  create: { to: "pending", actor: "system" },
  events: {
    resolve: { from: ["pending"], to: "resolved", actor: "manager" },
  },
} as const;

export type MergeConflictMove = keyof typeof declaration.events;

export const mergeConflictMachine: lifecycle.Machine<InventoryEngine, "InventoryMergeConflict", InventoryMergeConflictStatus, MergeConflictMove, never, "status", "id", "orgId"> = {
  ...declaration,
  audit: writeMoveLog,
};

export type _StatesAreTheEnum = Expect<Equal<(typeof declaration.states)[number], InventoryMergeConflictStatus>>;
