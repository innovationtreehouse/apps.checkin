import type { ReceiptAuditAction } from "./auditActions";

/** The audit reason of a reading refused because the uploader's daily allowance was used up. */
export const DAILY_LIMIT_REACHED = "daily limit reached";

/** The audit action of a reading put back in the queue because the uploader's daily allowance was used up. */
export const OCR_DELAYED = "ocr_delayed" satisfies ReceiptAuditAction;
