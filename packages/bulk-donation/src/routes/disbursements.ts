/** Disbursements: holds, resubmit and fees-only release, completed events. */
import { httpError, mapServiceErrors, pageArgs, query } from "@checkin/component-kit";
import { z } from "zod";
import { disbursementService } from "../services/disbursementService";
import { getOrgId } from "../runtime";
import type { DonationRouteHandler } from "../contract";
import { auditContext, parseBodyCapped } from "./_shared";

function disbursementId(params: Record<string, string>): string {
  const id = params.disbursementId?.trim();
  if (!id) throw httpError(400, "Invalid disbursementId");
  return id;
}

export const listHolds: DonationRouteHandler = async ({ req }) => ({
  DisbursementHold: await disbursementService.listPendingHolds(await getOrgId(), pageArgs(query(req))),
});

export const resubmitHold: DonationRouteHandler = async ({ req, params }) => {
  const id = disbursementId(params);
  const orgId = await getOrgId();
  const audit = await auditContext(req);
  await mapServiceErrors(() => disbursementService.resubmitHold(orgId, id, audit));
  return {};
};

const releaseBody = z.object({ holdId: z.number().int().positive() });

export const releaseHold: DonationRouteHandler = async ({ req, params }) => {
  const id = disbursementId(params);
  const { holdId } = await parseBodyCapped(req, releaseBody);
  const orgId = await getOrgId();
  const audit = await auditContext(req);
  await mapServiceErrors(() => disbursementService.releaseFeesOnlyHold(orgId, id, holdId, audit));
  return {};
};

export const listEvents: DonationRouteHandler = async ({ req }) => ({
  DisbursementEvent: await disbursementService.listEvents(await getOrgId(), pageArgs(query(req))),
});
