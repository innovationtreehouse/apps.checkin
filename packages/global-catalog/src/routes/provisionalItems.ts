/** Provisional-item proposal route factories. */
import { mapServiceErrors, pageParams, parseBody, parseId, query } from "@checkin/component-kit";
import { ProvisionalApproveBodySchema, ProvisionalMapBodySchema, ProvisionalRejectBodySchema } from "../lib/bodies";
import { createProposalRepository } from "../repositories/proposal";
import { createCatalogRepository } from "../repositories/catalog";
import {
  approveProvisionalProposal,
  rejectProvisionalProposal,
  mapProvisionalToExisting,
} from "../services/provisionalGtinService";
import { getDb, getPrincipal } from "../runtime";
import type { CatalogRouteHandler } from "../contract";

const proposalRepo = () => createProposalRepository(getDb());
const catalogRepo = () => createCatalogRepository(getDb());

export const list: CatalogRouteHandler = async ({ req }) => {
  const sp = query(req);
  const { page, limit } = pageParams(sp);
  const { rows } = await proposalRepo().listProvisionalItemsPaginated(page, limit);
  return { ProvisionalItem: rows };
};

// The approved provisional gets a real GTIN; return the resulting Item so the
// client learns the new gtin13 from a real field.
export const approve: CatalogRouteHandler = async ({ req, params }) => {
  const id = parseId(params.id);
  const overrides = await parseBody(req, ProvisionalApproveBodySchema);
  const principal = await getPrincipal();
  const result = await mapServiceErrors(() => approveProvisionalProposal(id, principal.id, overrides, principal.name ?? undefined));
  return { Item: await catalogRepo().findItemByGtin13WithIncludes(result.realGtin13) };
};

export const reject: CatalogRouteHandler = async ({ req, params }) => {
  const id = parseId(params.id);
  const { rejectionReason } = await parseBody(req, ProvisionalRejectBodySchema);
  const principal = await getPrincipal();
  await mapServiceErrors(() => rejectProvisionalProposal(id, principal.id, rejectionReason));
  return {};
};

export const mapToExisting: CatalogRouteHandler = async ({ req, params }) => {
  const id = parseId(params.id);
  const { realGtin13 } = await parseBody(req, ProvisionalMapBodySchema);
  const principal = await getPrincipal();
  await mapServiceErrors(() => mapProvisionalToExisting(id, principal.id, realGtin13));
  return {};
};
