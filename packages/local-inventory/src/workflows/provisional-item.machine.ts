/**
 * The provisional item machine on `@checkin/lifecycle`'s engine: a provisional waits for the global
 * catalog's decision, which settles it once. `apply` moves an item by one of these events, scoped to
 * its organisation.
 */
import type * as lifecycle from "@checkin/lifecycle";
import type { Equal, Expect } from "@checkin/lifecycle";
import type { InventoryProvisionalItemStatus } from "../lib/db/schema";
import { writeMoveLog, type InventoryEngine } from "./engine";

const declaration = {
  model: "InventoryProvisionalItem",
  key: ["id"],
  scope: "orgId",
  states: ["pending", "approved", "rejected", "mapped_to_existing"],
  create: { to: "pending", actor: "system" },
  events: {
    approve:       { from: ["pending"], to: "approved", actor: "system" },
    reject:        { from: ["pending"], to: "rejected", actor: "system" },
    mapToExisting: { from: ["pending"], to: "mapped_to_existing", actor: "system" },
  },
} as const;

export type ProvisionalItemMove = keyof typeof declaration.events;

export const provisionalItemMachine: lifecycle.Machine<InventoryEngine, "InventoryProvisionalItem", InventoryProvisionalItemStatus, ProvisionalItemMove, never, "status", "id", "orgId"> = {
  ...declaration,
  audit: writeMoveLog,
};

export type _StatesAreTheEnum = Expect<Equal<(typeof declaration.states)[number], InventoryProvisionalItemStatus>>;
