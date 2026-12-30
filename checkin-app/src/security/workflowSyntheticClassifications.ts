/**
 * Non-Prisma response models the workflow-mapping library ships through
 * handler() (the catalogSyntheticClassifications.ts pattern).
 *
 * The receipt list, detail and counts return parsed projections of the stored
 * `receiptJson` (`personal`, never granted), and handler()'s stripper drops any
 * bag key that isn't a known model. These shapes carry no submitter or
 * reimbursement field, so the stripper never passes one through even if a
 * projection grows one.
 *
 * Money and vendor are `internal` (what was spent, with whom); line text,
 * quantities, workflow status and the count of the receipt's lines still open
 * on the receive queue (`openBackorders`) are `public`. Ids that tie back to the
 * receipt library are `internal`, as on the generated models.
 *
 * Hand-authored, not generated: it describes an API response, not a table. This
 * is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  // One queue row (receiptService.list).
  WorkflowReceiptSummary: {
    id: "public",
    orgId: "internal",
    receiptId: "internal",
    state: "public",
    vendorName: "internal",
    receiptTotalCents: "internal",
    currency: "public",
    lineItemCount: "public",
    openBackorders: "public",
    validationNotes: "internal",
    createdAt: "public",
    updatedAt: "public",
  },
  // The parsed receipt on the detail screen (receiptService.detail).
  WorkflowReceiptView: {
    receiptId: "internal",
    orgId: "internal",
    vendorName: "internal",
    currency: "public",
    receiptTotalCents: "internal",
    taxCents: "internal",
    shippingCents: "internal",
    discountCents: "internal",
    receiptDate: "public",
    isInKind: "internal",
    openBackorders: "public",
  },
  WorkflowReceiptLineView: {
    receiptLineItemId: "internal",
    lineNumber: "public",
    description: "public",
    partNumber: "public",
    manufacturer: "public",
    quantity: "public",
    unitPriceCents: "internal",
    totalPriceCents: "internal",
    isDelayed: "public",
  },
  // Queue badge counts (receiptService.counts).
  WorkflowReceiptCount: {
    pending_review: "public",
    apply_failed: "public",
    applying: "public",
  },
  // A provisional catalog part on the receipt picker, keyed by these response
  // names: gtin13 ← ProvisionalItem.provisionalGtin13, name ← proposedName,
  // status ← status (all public). No rejection detail.
  WorkflowProvisionalPart: {
    gtin13: "public",
    name: "public",
    status: "public",
  },
  // A vendor whose receipts skip receiving as non-inventory. vendorName is the
  // name as a receipt gave it and addedByName the manager who listed it, both
  // `internal` like WorkflowAuditLog.actorUsername; the matching key stays server-side.
  WorkflowNonInventoryVendor: {
    id: "public",
    vendorName: "internal",
    addedByName: "internal",
    createdAt: "public",
  },
} as const;

export const relations = {
  WorkflowReceiptView: {
    lineItems: { model: "WorkflowReceiptLineView", isList: true },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {
  WorkflowReceiptSummary: ["vendorName", "receiptTotalCents"],
  WorkflowReceiptView: ["vendorName", "receiptTotalCents", "taxCents", "shippingCents", "discountCents"],
  WorkflowReceiptLineView: ["unitPriceCents", "totalPriceCents"],
} as const;
