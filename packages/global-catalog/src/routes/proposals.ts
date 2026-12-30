/**
 * Item-reference proposal route factories. Action routes (approve /
 * reject) return an empty bag: the services return void, so the response is a
 * bare 200 and the client refetches the list.
 */
import { mapServiceErrors, pageParams, parseBody, parseId, query } from "@checkin/component-kit";
import { z } from "zod";
import { createProposalRepository } from "../repositories/proposal";
import { approveItemReferenceProposal, rejectItemReferenceProposal } from "../services/proposalService";
import { getDb, getPrincipal } from "../runtime";
import type { CatalogRouteHandler } from "../contract";

const repo = () => createProposalRepository(getDb());
const rejectSchema = z.object({ rejectionReason: z.string().trim().min(1, "rejectionReason is required") });

export const list: CatalogRouteHandler = async ({ req }) => {
  const sp = query(req);
  const { page, limit } = pageParams(sp);
  const { rows } = await repo().listPendingItemReferenceProposalsPaginated(page, limit);
  return { ItemReferenceProposal: rows };
};

export const approve: CatalogRouteHandler = async ({ params }) => {
  const id = parseId(params.id);
  const principal = await getPrincipal();
  await mapServiceErrors(() => approveItemReferenceProposal(id, principal.id, principal.name ?? undefined));
  return {};
};

export const reject: CatalogRouteHandler = async ({ req, params }) => {
  const id = parseId(params.id);
  const { rejectionReason } = await parseBody(req, rejectSchema);
  const principal = await getPrincipal();
  await mapServiceErrors(() => rejectItemReferenceProposal(id, principal.id, rejectionReason));
  return {};
};
