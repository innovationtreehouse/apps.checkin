/**
 * X8: workflow-mapping's CatalogSubmissions bound in-process to the catalog's
 * proposal, conflict and provisional-GTIN services. Each payload is parsed with its
 * receipt-types schema, then stamped with the injected org. Catalog errors propagate, so
 * associate and propose fail rather than skip catalog curation.
 */
import { conflictResolutionService, proposalService, provisionalGtinService } from "@checkin/global-catalog";
import {
  catalogItemReferenceProposalSchema,
  catalogProvisionalItemProposalSchema,
  catalogReferenceConflictSchema,
} from "@checkin/receipt-types";
import type { CatalogSubmissions, OrgIdentity } from "@checkin/workflow-mapping";

export function createCatalogSubmissions(org: () => Promise<OrgIdentity>): CatalogSubmissions {
  return {
    async proposeItemReference(p) {
      const proposal = catalogItemReferenceProposalSchema.parse(p);
      const { id: orgId, name: orgName } = await org();
      const { id } = await proposalService.createItemReferenceProposal({ ...proposal, orgId, orgName });
      return { id };
    },

    async reportConflict(p) {
      const conflict = catalogReferenceConflictSchema.parse(p);
      const { id: orgId } = await org();
      return conflictResolutionService.reportConflict({ ...conflict, orgId });
    },

    async allocateProvisionalGtin() {
      return (await provisionalGtinService.allocateNextProvisionalGtin()).gtin13;
    },

    async proposeProvisionalItem(p) {
      const proposal = catalogProvisionalItemProposalSchema.parse(p);
      const { id: orgId, name: orgName } = await org();
      await provisionalGtinService.createProvisionalItem({ ...proposal, orgId, orgName });
    },
  };
}
