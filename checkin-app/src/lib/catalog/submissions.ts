/**
 * X8: workflow-mapping's CatalogSubmissions bound in-process to the catalog's
 * proposal, conflict and provisional-GTIN services. Each payload is parsed with its
 * receipt-types schema, then stamped with the injected org. A payload outside the schema is
 * a 400; catalog errors propagate, so associate and propose fail rather than skip catalog curation.
 */
import { zodHttpError } from "@checkin/component-kit";
import { conflictResolutionService, proposalService, provisionalGtinService } from "@checkin/global-catalog";
import {
  catalogItemReferenceProposalSchema,
  catalogProvisionalItemProposalSchema,
  catalogReferenceConflictSchema,
} from "@checkin/receipt-types";
import type { CatalogSubmissions, OrgIdentity } from "@checkin/workflow-mapping";
import type { z } from "zod";

function parseContract<S extends z.ZodType>(schema: S, payload: unknown): z.infer<S> {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw zodHttpError(parsed.error, "Invalid catalog submission");
  return parsed.data;
}

export function createCatalogSubmissions(org: () => Promise<OrgIdentity>): CatalogSubmissions {
  return {
    async proposeItemReference(p) {
      const proposal = parseContract(catalogItemReferenceProposalSchema, p);
      const { id: orgId, name: orgName } = await org();
      const { id } = await proposalService.createItemReferenceProposal({ ...proposal, orgId, orgName });
      return { id };
    },

    async reportConflict(p) {
      const conflict = parseContract(catalogReferenceConflictSchema, p);
      const { id: orgId } = await org();
      return conflictResolutionService.reportConflict({ ...conflict, orgId });
    },

    async allocateProvisionalGtin() {
      return (await provisionalGtinService.allocateNextProvisionalGtin()).gtin13;
    },

    async proposeProvisionalItem(p) {
      const proposal = parseContract(catalogProvisionalItemProposalSchema, p);
      const { id: orgId, name: orgName } = await org();
      await provisionalGtinService.createProvisionalItem({ ...proposal, orgId, orgName });
    },
  };
}
