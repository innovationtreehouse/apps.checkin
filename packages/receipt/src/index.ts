// Public surface of the @checkin/receipt library. Pages and nav are the ./pages/* and ./nav
// subpath exports; the host mounts the route factories under its handler().
export * from "./contract";
export * from "./runtime";
export { db, getPrisma } from "./db";
export { checkReceiptFile, MAX_FILE_BYTES } from "./lib/file-type";
export { createAnthropicOcr, fixtureOcr } from "./lib/ocr";
export { MAX_IMPORT_BATCH, MAX_LINE_ITEMS } from "./lib/schemas";
export { DEFAULT_LIMITS, type ReceiptLimits } from "./lib/limits";
export { parseListFilter, type ReceiptListFilter } from "./lib/listFilter";
export type { ReceiptRow } from "./repositories/receipt";
export { receiptService, readsInFlight, type Access, type FinanceCounts, type SubmitterReceipt } from "./services/receiptService";
export { importReceipts, type ImportRowResult } from "./services/importService";
export { orgSettingsService } from "./services/orgSettingsService";
export { createGmailReader } from "./lib/gmail";
export { createMemoryFileStore } from "./lib/fileStorage";
export { takeInMailbox, type MailIntakeResult } from "./services/mailIntake";
export { sweepOutcomeNotices } from "./services/outcomeNotices";
export { sweepInterruptedOcr, sweepStuckUploaded } from "./services/catchUp";
export { countHeldMailDueForDiscard, discardUnclaimedHeldMail, sweepExpiredFiles } from "./services/retention";
export { countUnprocessedMailExpiringSoon, mailQueueService } from "./services/mailQueueService";
export { receiptStateCounts, RECEIPT_STATES, type ReceiptStateCount } from "./services/stateCounts";
export * as routes from "./routes";
export { MAX_UPLOAD_BODY_BYTES } from "./routes/_shared";

export { dismissStuckItem, problemNotices, READING_FAILURES_NOTICE_AT, retryStuckItem, stuckItems, type ReceiptStuckStep } from "./stuckItems";
export { MAIL_INTAKE_ALERT_STEPS, type MailIntakeAlertDetail, type MailIntakeAlertKind } from "./mailIntakeAlerts";
