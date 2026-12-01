/** Gifts: the lists and detail, and the two owner decisions. */
import { httpError, mapServiceErrors, pageArgs, parseBody, parseId, query } from "@checkin/component-kit";
import { z } from "zod";
import { transactionService } from "../services/transactionService";
import { getOrgId } from "../runtime";
import type { DonationRouteHandler } from "../contract";
import { auditContext } from "./_shared";

const ownerSchema = z.object({
  budgetOwnerId: z.number().int().positive("budgetOwnerId is required"),
  assignFutureMatchingComment: z.boolean().optional(),
});

export const list: DonationRouteHandler = async ({ req }) => {
  const raw = new URL(req.url).searchParams.get("assigned");
  if (raw !== null && raw !== "true" && raw !== "false") throw httpError(400, "assigned must be true or false");
  return { Transaction: await transactionService.listTransactions(await getOrgId(), raw ?? undefined, pageArgs(query(req))) };
};

export const unassigned: DonationRouteHandler = async ({ req }) => {
  return { Transaction: await transactionService.listUnassignedTransactions(await getOrgId(), pageArgs(query(req))) };
};

export const detail: DonationRouteHandler = async ({ params }) => {
  const id = parseId(params.id);
  const row = await transactionService.getTransaction(await getOrgId(), id);
  if (!row) throw httpError(404, "Transaction not found");
  return { Transaction: row };
};

export const assignOwner: DonationRouteHandler = async ({ req, params }) => {
  const id = parseId(params.id);
  const { budgetOwnerId, assignFutureMatchingComment } = await parseBody(req, ownerSchema);
  const orgId = await getOrgId();
  const audit = await auditContext(req);
  return {
    Transaction: await mapServiceErrors(() =>
      transactionService.assignOwner(orgId, id, budgetOwnerId, assignFutureMatchingComment ?? false, audit),
    ),
  };
};

export const markOrganizationalLevel: DonationRouteHandler = async ({ req, params }) => {
  const id = parseId(params.id);
  const orgId = await getOrgId();
  const audit = await auditContext(req);
  return { Transaction: await mapServiceErrors(() => transactionService.markOrganizationalLevel(orgId, id, audit)) };
};
