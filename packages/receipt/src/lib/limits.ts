// Intake limits. Each daily window is the rolling 24 hours before the request.

export interface ReceiptLimits {
  /** Uploads one person may make by hand, or be assigned by finance; counts all their receipts. */
  uploadsPerPersonPerDay: number;
  /** Mailed receipts one person may add; counts only their own mailed receipts, not ones finance assigned. */
  mailUploadsPerPersonPerDay: number;
  /** Mailed receipts a program lead or Board member may add. */
  mailUploadsPerRaisedPersonPerDay: number;
  /** Stored file bytes one person may add. */
  uploadBytesPerPersonPerDay: number;
  /** Stored file bytes the whole org may add. */
  uploadBytesPerDay: number;
  /** Model calls (auto upload and retry) one person may make. */
  ocrCallsPerPersonPerDay: number;
  /** Mailed receipts one sender may have waiting on reading or on themselves (not on finance); past it their next mailed file is refused. Not a daily window. */
  mailWaitingPerSender: number;
}

const MB = 1024 * 1024;

export const DEFAULT_LIMITS: ReceiptLimits = {
  uploadsPerPersonPerDay: 30,
  mailUploadsPerPersonPerDay: 5,
  mailUploadsPerRaisedPersonPerDay: 25,
  uploadBytesPerPersonPerDay: 100 * MB,
  uploadBytesPerDay: 500 * MB,
  ocrCallsPerPersonPerDay: 50,
  mailWaitingPerSender: 50,
};

export const DAY_MS = 24 * 60 * 60 * 1000;
