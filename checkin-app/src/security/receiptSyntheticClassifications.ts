/**
 * Non-Prisma response models the receipt library ships through handler()
 * (the catalogSyntheticClassifications.ts pattern).
 *
 * ReceiptView — the receipt as the library returns it: `Receipt` and its
 * `ReceiptDetail` flattened into one row (repositories/receipt.ts `ReceiptRow`),
 * plus the detail screen's line items and review reasons and "My receipts"'
 * paid status (`reimbursement`: `{ paidOn }` or null), and on a stuck receipt its
 * first failure's time (`lastPushFailedAt`) and, on the single-receipt read, its
 * step's last error (`lastError`), a flow or
 * push error. It is the receipt's `lastError` column, so it keeps that column's
 * `personal` tier. A finalized receipt also carries its
 * purchase's outcome downstream (`purchaseOutcome`): receiving's progress, the
 * expense's status with each rejected line's note, and an in-kind gift's
 * decision. The line notes are approvers' free text, so the field is `personal`,
 * like `validationNotes`. A rejected receipt says whether its uploader has yet
 * to acknowledge the rejection (`rejectionUnacknowledged`), which keeps it in
 * their My receipts pill until they do. On a signed note in lieu of a receipt,
 * `noteReason` is why there is no receipt, free text that may say something
 * personal, so it is `personal`; `notePaymentType` is how the purchase was paid
 * (cash, check, own card, other), `internal`. Tiers match the generated
 * models field for field, for every column the view carries. No file column is listed, so the stripper drops one if
 * a projection ever passes it through: the file leaves only through the file
 * route (plan rule 7).
 *
 * ReceiptLineView — a line item stamped with its receipt's `uploadedByUserId`
 * and `reimburseePersonId`. A line row has no owner column of its own, and the
 * stripper scopes each nested row by itself, so without the stamps a submitter's
 * `their_own` view would strip every line of their own receipt. A line without
 * them fails closed.
 *
 * ReceiptQueueCounts — how many of the org's receipts each review queue holds:
 * a count per state, finalized receipts not yet delivered, and those whose push
 * failed (`failedPushes`). `actionableByState` is the per-state count a finance
 * viewer can act on, filled for finance viewers only. Counts only, `internal`.
 *
 * ReceiptImportResult — one row of a bulk-import response. ReceiptPushResult —
 * a manual S1 re-send's outcome. Both are financial plumbing, `internal`.
 *
 * ReceiptIgnoredFileView — one entry of the mailbox ignore list: a file's hash,
 * finance's free-text reason, the adding person's id and when. All `internal`
 * (owner ruling 2026-10-16): a hash fingerprints a file without holding it.
 *
 * ReceiptMailCatchUp — mail intake's run state: `status` (POST: started or
 * busy; GET: running or idle), when the last run ended (`lastRunAt`), and that
 * run's counts (`lastRun`: messages read, receipts made, held, still waiting,
 * failed, and whether work remains). Counts only, `internal`.
 *
 * ReceiptMailReplay — one captured email processed again: its `status`
 * (processed, waiting or expired) and, when expired, the `message` saying so.
 * No email content, key or header. `internal`.
 *
 * ReceiptMailMessageView — one captured email not yet processed, as the mail
 * page lists it for replay: its `id`, when it was received and captured,
 * whether its stored copy has `expired` and when it expires (`expiresAt`), all
 * `internal`, and why its last
 * processing failed (`processError`), `pii` like its column, since the reason
 * can quote a sender's address. Never the storage key or any email content: the
 * stripper drops every other column of `ReceiptMailMessage`.
 *
 * ReceiptOutcomeNoticeView — on the single-receipt read, why the receipt's
 * outcome email was not handed to the email outbox (`failureReason`). It is raw
 * error text, so it is `personal`, and it has no `their_own` binding: only a
 * view granting `everyones:personal` (finance, the Board) sees it, never the
 * uploader.
 *
 * ReceiptFlowStatus — how many records sit in each state of the receipt flow:
 * receipts (plus finalized ones not yet delivered), receiving records and
 * expenses, each a list of `{ state, label, count }`, and when they were read.
 * Counts only, no record field. Receiving and the time are `public`, matching
 * WorkflowReceiptCount; receipts and expenses are `internal`.
 *
 * ReceiptConfirmationView — a reimbursement waiting for the confirmation that
 * signs it, as the person reimbursed (or a Board member on their behalf) reads
 * it to confirm: the receipt's date, vendor, money and lines, its state, the
 * reimbursee's id the row is scoped by, whether a Board member confirms it on
 * the reimbursee's behalf (`onBehalf`), and, once the expense exists, the names
 * of the fields a finance change touched (`changedFields`). On a signed note in
 * lieu of a receipt it carries `noteReason` and `notePaymentType`, so the person
 * reimbursed reads the whole note they sign; their tiers match ReceiptView's. No
 * uploader, file, donor or `validationNotes` field. All `internal` but
 * `noteReason`, which is `personal`. ReceiptConfirmationLineView — a line,
 * stamped with the receipt's `reimburseePersonId` as ReceiptLineView is with the
 * uploader; a line without the stamp fails closed.
 *
 * ReceiptReimbursedView — a reimbursement naming the caller that someone else
 * uploaded, once finance has settled its receipt, as the person reimbursed reads
 * what became of it: the receipt's date, vendor and total, its state, the
 * reimbursee's id the row is scoped by, finance's reason when it was rejected
 * (`rejectionReason`, `personal` like `validationNotes`), whether QuickBooks shows
 * it paid (`reimbursement`), and its `purchaseOutcome` as on ReceiptView. No
 * uploader, file or donor field.
 *
 * ReceiptReimburseeOption — a person the uploader may name as reimbursee: the
 * Person's `id` and `name`, both `public` on Person, so any receipt submitter
 * reads them.
 *
 * ReceiptOcrSwitch — whether automatic reading of receipts is on (`ocrEnabled`).
 * A submitter's page reads it to hide "Read it again" while reading is off, so
 * it is `public`.
 *
 * ReceiptOcrAllowance — the person whose daily automatic-reading allowance
 * finance or the Board just reset: their `personId`, `public` as Person.id is.
 *
 * ReceiptDuplicateGroup — a receipt's duplicate group as finance compares it:
 * its members in upload order and the ids of the receipts dismissed against it.
 * ReceiptDuplicateMember — one member: its id, state, how it is shown (the
 * state, or a rejection with its reason) and, for a member rejected as a copy,
 * the id of the receipt kept in its place (`copyOfId`). The ids are `public`, as
 * Receipt.id is; the label carries a rejection reason, `personal` like
 * `validationNotes`; the uploader's name (`uploaderName`) is `pii`, for finance
 * and the Board only.
 *
 * ReceiptDuplicateQueueRow — one group in Finance review's Duplicates tab: its
 * oldest held member's id, vendor, date and total, how many live members it has,
 * whether one is rejected, and when the oldest was held. The id is `public`, as
 * Receipt.id is; the rejected marker describes other submitters' receipts, so it
 * is `pii`.
 *
 * ReceiptDuplicateNotice — on ReceiptView, the viewer's own other copy of the
 * receipt: its id (`matchId`), when it was uploaded, and its uploader
 * (`uploadedByUserId`), which scopes the notice `their_own`. A submitter reads
 * the notice only when that copy is theirs, so the stripper never hands them
 * another person's receipt (design Q6). All `internal`.
 * `copyOfId` names the receipt kept in place of one rejected as a copy and is
 * `public`, as Receipt.id is, so the uploader reads it. `copyOfLabel` names
 * that receipt, which may be another person's, as "receipt <id>"; it is `pii`.
 *
 * Hand-authored, not generated: these describe API responses, not tables. This
 * is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  ReceiptView: {
    id: "public",
    orgId: "internal",
    uploadedByUserId: "internal",
    uploadedAt: "internal",
    fileHash: "internal",
    mimeType: "internal",
    needsReimbursement: "internal",
    reimbursementFor: "pii",
    reimburseePersonId: "internal",
    intakeSource: "internal",
    isInKind: "internal",
    donorFirstName: "pii",
    donorLastName: "pii",
    donorCompanyName: "pii",
    donorSync: "internal",
    pushedAt: "internal",
    retailer: "internal",
    receiptNumber: "internal",
    orderNumber: "internal",
    receiptDate: "internal",
    currency: "internal",
    shippingCents: "internal",
    taxCents: "internal",
    tipCents: "internal",
    feeCents: "internal",
    discountCents: "internal",
    receiptTotalCents: "internal",
    state: "internal",
    ocrStartedAt: "internal",
    duplicateFlaggedAt: "internal",
    validationNotes: "personal",
    approvedAt: "internal",
    reviewedAt: "internal",
    qbTxnId: "internal",
    qbEntity: "internal",
    importSourceId: "internal",
    financialReviewReasons: "internal",
    complete: "internal",
    reimbursement: "internal",
    lastPushFailedAt: "internal",
    lastError: "personal",
    purchaseOutcome: "personal",
    rejectionUnacknowledged: "internal",
    copyOfId: "public",
    copyOfLabel: "pii",
    rotation: "internal",
    noteReason: "personal",
    notePaymentType: "internal",
  },
  ReceiptLineView: {
    id: "internal",
    receiptId: "internal",
    uploadedByUserId: "internal",
    reimburseePersonId: "internal",
    lineNumber: "internal",
    description: "internal",
    partNumber: "internal",
    manufacturer: "internal",
    quantity: "internal",
    unitPriceCents: "internal",
    totalPriceCents: "internal",
    isDelayed: "internal",
  },
  ReceiptConfirmationView: {
    id: "internal",
    reimburseePersonId: "internal",
    state: "internal",
    retailer: "internal",
    receiptDate: "internal",
    currency: "internal",
    shippingCents: "internal",
    taxCents: "internal",
    tipCents: "internal",
    feeCents: "internal",
    discountCents: "internal",
    receiptTotalCents: "internal",
    onBehalf: "internal",
    changedFields: "internal",
    noteReason: "personal",
    notePaymentType: "internal",
  },
  ReceiptReimbursedView: {
    id: "internal",
    reimburseePersonId: "internal",
    state: "internal",
    retailer: "internal",
    receiptDate: "internal",
    currency: "internal",
    receiptTotalCents: "internal",
    rejectionReason: "personal",
    reimbursement: "internal",
    purchaseOutcome: "personal",
  },
  ReceiptConfirmationLineView: {
    id: "internal",
    reimburseePersonId: "internal",
    lineNumber: "internal",
    description: "internal",
    quantity: "internal",
    unitPriceCents: "internal",
    totalPriceCents: "internal",
    isDelayed: "internal",
  },
  ReceiptImportResult: {
    importSourceId: "internal",
    status: "internal",
    id: "internal",
    state: "internal",
    error: "internal",
  },
  ReceiptPushResult: {
    pushed: "internal",
  },
  ReceiptQueueCounts: {
    byState: "internal",
    notPushed: "internal",
    failedPushes: "internal",
    actionableByState: "internal",
  },
  ReceiptFlowStatus: {
    asOf: "public",
    receipt: "internal",
    receiving: "public",
    expense: "internal",
  },
  ReceiptReimburseeOption: {
    id: "public",
    name: "public",
  },
  ReceiptOcrSwitch: {
    ocrEnabled: "public",
  },
  ReceiptOcrAllowance: {
    personId: "public",
  },
  ReceiptDuplicateNotice: {
    matchId: "internal",
    uploadedAt: "internal",
    uploadedByUserId: "internal",
  },
  ReceiptDuplicateGroup: {
    dismissed: "public",
  },
  ReceiptDuplicateMember: {
    id: "public",
    state: "internal",
    label: "personal",
    copyOfId: "public",
    uploaderName: "pii",
  },
  ReceiptDuplicateQueueRow: {
    id: "public",
    retailer: "internal",
    receiptDate: "internal",
    receiptTotalCents: "internal",
    memberCount: "internal",
    includesRejected: "pii",
    oldestHeldAt: "internal",
  },
  ReceiptIgnoredFileView: {
    id: "internal",
    orgId: "internal",
    fileHash: "internal",
    reason: "internal",
    addedByUserId: "internal",
    createdAt: "internal",
  },
  ReceiptMailCatchUp: { status: "internal", lastRunAt: "internal", lastRun: "internal" },
  ReceiptMailReplay: { status: "internal", message: "internal" },
  ReceiptMailMessageView: { id: "internal", receivedAt: "internal", capturedAt: "internal", expired: "internal", expiresAt: "internal", processError: "pii" },
  ReceiptOutcomeNoticeView: { failureReason: "personal" },
} as const;

export const relations = {
  ReceiptView: {
    lineItems: { model: "ReceiptLineView", isList: true },
    duplicateNotice: { model: "ReceiptDuplicateNotice", isList: false },
  },
  ReceiptConfirmationView: {
    lineItems: { model: "ReceiptConfirmationLineView", isList: true },
  },
  ReceiptDuplicateGroup: {
    members: { model: "ReceiptDuplicateMember", isList: true },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {
  ReceiptView: ["retailer", "uploadedByUserId", "reimbursementFor", "reimburseePersonId", "donorFirstName", "donorLastName", "donorCompanyName", "shippingCents", "taxCents", "tipCents", "feeCents", "discountCents", "receiptTotalCents"],
  ReceiptLineView: ["uploadedByUserId", "reimburseePersonId", "unitPriceCents", "totalPriceCents"],
  ReceiptConfirmationView: ["retailer", "reimburseePersonId", "shippingCents", "taxCents", "tipCents", "feeCents", "discountCents", "receiptTotalCents"],
  ReceiptConfirmationLineView: ["reimburseePersonId", "unitPriceCents", "totalPriceCents"],
  ReceiptReimbursedView: ["retailer", "reimburseePersonId", "receiptTotalCents"],
  ReceiptDuplicateQueueRow: ["retailer", "receiptTotalCents"],
  ReceiptDuplicateMember: ["uploaderName"],
} as const;
