/**
 * The item-reference proposal machine on `@checkin/lifecycle`'s engine: an org's proposed part
 * reference, from submission to a catalog manager's decision. Approving one supersedes the pending
 * proposals for the same part.
 */
import type * as lifecycle from "@checkin/lifecycle";
import type { Equal, Expect } from "@checkin/lifecycle";
import type { $Enums } from "../generated/prisma/client";
import { logAs, type CatalogEngine } from "./engine";

const declaration = {
  model: "ItemReferenceProposal",
  key: ["id"],
  states: ["pending", "approved", "rejected", "superseded"],
  create: { to: "pending", actor: "submitter" },
  events: {
    approve:   { from: ["pending"], to: "approved", actor: "catalog manager" },
    reject:    { from: ["pending"], to: "rejected", actor: "catalog manager" },
    supersede: { from: ["pending"], to: "superseded", actor: "system" },
  },
} as const;

export const itemReferenceProposalMachine: lifecycle.Machine<CatalogEngine, "ItemReferenceProposal", $Enums.ItemReferenceProposalStatus, keyof typeof declaration.events> = {
  ...declaration,
  audit: logAs("item_reference_proposal"),
};

export type _StatesAreTheEnum = Expect<Equal<(typeof declaration.states)[number], $Enums.ItemReferenceProposalStatus>>;
