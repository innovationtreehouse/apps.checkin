export type ReceiptState =
  | "uploaded"
  | "ocr_queued"
  | "auto_upload"
  | "ocr_failed"
  | "duplicate_flagged"
  | "validation_failed"
  | "submitter_review"
  | "financial_review"
  | "flow_error"
  | "discarded"
  | "rejected"
  | "receipt_finalized";

export type LineItemApprovalStatus =
  | "pending"
  | "approved"
  | "exception_raised"
  | "unknown"
  | "finance_assigned"
  | "rejected";

export type RecognitionStatus =
  | "unrecognized"
  | "recognized"
  | "provisional"
  | "non_inventory";

export { USAGE_BEHAVIORS, type UsageBehavior } from "./usage-behaviors";

export { ResolvedInventoryDeltaSchema, ResolvedInventoryDeltaLineItemSchema } from "./resolved-inventory-delta";
export type { ResolvedInventoryDelta, ResolvedInventoryDeltaLineItem } from "./resolved-inventory-delta";

export {
  CompletedReceiptSchema,
  CompletedReceiptLineItemSchema,
  CompletedReceiptFinanceReviewSchema,
  CompletedReceiptSubmitterConfirmationSchema,
  CURRENCY_CODE,
  DEFAULT_CURRENCY,
  FINANCIAL_REVIEW_REASONS,
  MAX_LINE_QUANTITY,
} from "./completed-receipt";
export type {
  CompletedReceipt,
  CompletedReceiptLineItem,
  CompletedReceiptFinanceReview,
  CompletedReceiptSubmitterConfirmation,
  FinancialReviewReason,
} from "./completed-receipt";

// X13 — receipt → donations in-kind donor contract
export {
  InKindDonorSchema,
  InKindDonorEntrySchema,
  InKindDonorFieldsSchema,
  DonorEmailSchema,
  donorEmailRule,
  DONOR_NAME_MAX,
  DONOR_COMPANY_MAX,
  DONOR_EMAIL_MAX,
  DONOR_EMAIL_MISSING,
  NO_DONOR_EMAIL_LABEL,
} from "./in-kind-donor";
export type { InKindDonor } from "./in-kind-donor";

export {
  RECEIPT_CONTRACT_VERSION,
  majorVersion,
  isContractVersionCompatible,
} from "./contract";

// S5 — global-catalog → consumers org-event contract
export {
  orgEventPayloadSchema,
  parseOrgEvent,
  ORG_EVENT_TYPES,
  itemReferenceProposalApprovedSchema,
  itemReferenceProposalSupersededSchema,
  itemReferenceProposalRejectedSchema,
  conversionChallengeAcceptedSchema,
  conversionChallengeRejectedSchema,
  provisionalApprovedSchema,
  provisionalRejectedSchema,
  provisionalMappedToExistingSchema,
} from "./org-events";
export type { OrgEventPayload, OrgEventType } from "./org-events";

// S4 — workflow-mapping → global-catalog submission contract
export {
  catalogLookupEntrySchema,
  catalogItemsLookupSchema,
  catalogCheckReferencesSchema,
  catalogItemReferenceProposalSchema,
  catalogProvisionalItemProposalSchema,
  catalogReferenceConflictSchema,
} from "./catalog-submissions";
export type {
  CatalogItemsLookup,
  CatalogCheckReferences,
  CatalogItemReferenceProposal,
  CatalogProvisionalItemProposal,
  CatalogReferenceConflict,
} from "./catalog-submissions";
