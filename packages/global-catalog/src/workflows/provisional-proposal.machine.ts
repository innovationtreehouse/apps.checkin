/**
 * The provisional-item proposal machine on `@checkin/lifecycle`'s engine: a part an org received
 * before the catalog had it, from submission to a catalog manager's decision.
 */
import type * as lifecycle from "@checkin/lifecycle";
import type { Equal, Expect } from "@checkin/lifecycle";
import type { $Enums } from "../generated/prisma/client";
import { logAs, type CatalogEngine } from "./engine";

const declaration = {
  model: "ProvisionalItem",
  key: ["id"],
  states: ["pending", "approved", "rejected", "mapped_to_existing"],
  create: { to: "pending", actor: "submitter" },
  events: {
    // The approve command refuses a proposal with no category or subcategory before it moves one.
    approve:       { from: ["pending"], to: "approved", actor: "catalog manager" },
    reject:        { from: ["pending"], to: "rejected", actor: "catalog manager" },
    mapToExisting: { from: ["pending"], to: "mapped_to_existing", actor: "catalog manager" },
  },
} as const;

export const provisionalProposalMachine: lifecycle.Machine<CatalogEngine, "ProvisionalItem", $Enums.ProvisionalItemStatus, keyof typeof declaration.events> = {
  ...declaration,
  audit: logAs("provisional_item_proposal"),
};

export type _StatesAreTheEnum = Expect<Equal<(typeof declaration.states)[number], $Enums.ProvisionalItemStatus>>;
