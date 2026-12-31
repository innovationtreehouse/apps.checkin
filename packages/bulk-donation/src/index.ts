// Public surface of the @checkin/bulk-donation library: domain, ports and route factories;
// screens and nav are the ./pages/* and ./nav exports.
export * from "./contract";
export * from "./runtime";
export * from "./inKind";
export { db, getPrisma, isUniqueConstraintError, type DbOrTx } from "./db";
export type {
  UploadedFile,
  Transaction,
  TransactionCommentRule,
  AccountMap,
  DisbursementHold,
  DisbursementEvent,
  DisbursementSnapshot,
  WorkflowEvent,
  ManualInKindDonation,
  ManualInKindDonationLine,
  InKindDonationLine,
  InKindBooking,
} from "./generated/prisma/client";
export * from "./lib/account-map-lookup";
export * from "./lib/csv-parser";
export * from "./lib/disbursement-processor";
export * from "./lib/domain-rules";
export * from "./lib/in-kind-poster";
export * from "./lib/deposit-handover";
export { recordEvent, type EntityType, type WorkflowEventInput } from "./repositories/audit";
export * from "./services/settingsService";
export { misTypedQuickBooksPicks } from "./services/quickBooksPicks";
export { unfinishedBucketUses, type BucketUse } from "./services/bucketUses";
export { accountMapService } from "./services/accountMapService";
export { commentRuleService } from "./services/commentRuleService";
export { disbursementService } from "./services/disbursementService";
export { inKindService, type InKindMoney, type InKindMoneyLine, type SettleKind } from "./services/inKindService";
export {
  inKindAcceptService,
  type InKindOutcome,
  type InKindSource,
  type WaitingOn,
} from "./services/inKindAcceptService";
export { spreadToTotal } from "./lib/in-kind-value";
export {
  InKindDecisionInputSchema,
  ManualInKindInputSchema,
  MAX_IN_KIND_LINE_QUANTITY,
  MAX_IN_KIND_LINE_VALUE_CENTS,
  MAX_IN_KIND_LINES,
  MAX_IN_KIND_TOTAL_CENTS,
  type InKindDecisionInput,
  type ManualInKindInput,
} from "./lib/in-kind-schemas";
export { manualInKindService } from "./services/manualInKindService";
export { getNavCounts, type DonationNavCounts } from "./services/navCountsService";
export { transactionService } from "./services/transactionService";
export { uploadedFileService } from "./services/uploadedFileService";
export { seedBulkDonation, type BulkDonationSeed } from "./seed";
export { disbursementMachine, STATES } from "./workflows/disbursement.machine";
export { sendDisbursementEvent, type AuditContext } from "./workflows/disbursement.actor";
export { WorkflowTransitionError } from "@checkin/workflows";
export * as routes from "./routes";

export { retryStuckItem, stuckItems, type GiftStuckStep } from "./stuckItems";
export { letterKey, sweepDonorLetters, type LetterState } from "./lib/donor-letters";
