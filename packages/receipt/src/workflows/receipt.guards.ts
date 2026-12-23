export type ReceiptMachineContext = {
  detailsMissing: boolean;
  isDuplicate: boolean;
  mathValid: boolean;
  needsReimbursement: boolean;
  cameByEmail: boolean;
  readByOcr: boolean;
  isNote: boolean;
  submitterReviewed: boolean;
  financialApproved: boolean;
  needsFinancialReview: boolean;
};

export const NEUTRAL_CONTEXT: ReceiptMachineContext = {
  detailsMissing: false,
  isDuplicate: false,
  mathValid: true,
  needsReimbursement: false,
  cameByEmail: false,
  readByOcr: false,
  isNote: false,
  submitterReviewed: false,
  financialApproved: false,
  needsFinancialReview: false,
};

/** The checks `RUN_PIPELINE` runs, in its order: pure predicates over the facts the flow gathers. */
export const receiptGuards = {
  // A receipt without its retailer, date or total goes back to its submitter before any other check.
  detailsMissing:       (context: ReceiptMachineContext) => context.detailsMissing,
  isDuplicate:          (context: ReceiptMachineContext) => context.isDuplicate,
  mathInvalid:          (context: ReceiptMachineContext) => !context.mathValid,
  // Email cannot carry reimbursement, in-kind or donor, and OCR output is a proposal, so a mailed
  // or machine-read receipt waits for its uploader to confirm it. A note waits for its purchaser's signature.
  needsSubmitterReview: (context: ReceiptMachineContext) =>
    (context.cameByEmail || context.readByOcr || context.needsReimbursement || context.isNote) && !context.submitterReviewed,
  needsFinancialReview: (context: ReceiptMachineContext) => !context.financialApproved && context.needsFinancialReview,
};
