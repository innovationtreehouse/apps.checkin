/**
 * Non-Prisma response models the expense library ships through handler()
 * (the catalogSyntheticClassifications.ts pattern).
 *
 * Counts, the injected bucket list, per-line sign-off status, the capital-seed
 * result and QuickBooks match candidates are not Prisma models, and handler()'s
 * stripper drops any bag key that isn't a known model. Who is reimbursed is `pii`
 * wherever it appears: a candidate's `vendorRef` (on a Bill the vendor is the
 * reimbursee), a QuickBooks Vendor's name, and the reimbursee's id and name.
 * Stored error text (a queue reason's detail, a failed intake's reason) is
 * `personal`, and so is the count of a person's earlier notes in lieu of a receipt.
 * Everything else is `internal`. No shape names a signer, and
 * what a caller may do on a line describes that caller only.
 *
 * Hand-authored, not generated: it describes API responses, not tables. This is a
 * security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  // GET /api/counts: one count per queue view.
  ExpenseCounts: {
    assign_ownership: "internal",
    owner_approval: "internal",
    owner_exception: "internal",
    capital_review: "internal",
    set_depreciation_cycle: "internal",
    qb_pending: "internal",
  },
  // `total` for a list's .../count endpoint (numbered pagination).
  ExpenseListCount: {
    total: "internal",
  },
  // Beside a response's catalog names: true when the catalog couldn't be read, so names are missing.
  ExpenseCatalogNames: {
    unavailable: "internal",
  },
  // A budget-owner bucket from the injected OwnerDirectory.
  ExpenseBucketView: {
    id: "internal",
    name: "internal",
    archivedAt: "internal",
  },
  // Per line: seats filled, missing and blocked (seat names only, no signer),
  // the acts the caller may take there (`actions`, ExpenseLineActionView) and
  // the open steps waiting on others. `actions`, `awaiting` and
  // `mayRecordBoardAuthorization` describe the caller only and name no one else.
  ExpenseLineSignoffStatus: {
    lineItemId: "internal",
    filled: "internal",
    missing: "internal",
    blocked: "internal",
    awaiting: "internal",
    mayRecordBoardAuthorization: "internal",
  },
  // One act the caller may take on a line: the act, the seat a `sign` fills,
  // whether it is the line's main button and whether it needs a note.
  ExpenseLineActionView: {
    act: "internal",
    seat: "internal",
    primary: "internal",
    noteRequired: "internal",
  },
  // POST /api/capital-assets/seed outcome.
  ExpenseCapitalSeedResult: {
    created: "internal",
    skipped: "internal",
    errors: "internal",
  },
  ExpenseCapitalSeedRow: {
    assetNumber: "internal",
    status: "internal",
    error: "internal",
  },
  // A QuickBooks Purchase or Bill offered to finance as a match for a line.
  ExpenseQbCandidateView: {
    id: "internal",
    txnDate: "internal",
    totalCents: "internal",
    accountRef: "internal",
    vendorRef: "pii",
  },
  // A QuickBooks Vendor offered to finance for the reimbursee link; names are often people's.
  ExpenseQbVendorOption: {
    id: "internal",
    displayName: "pii",
  },
  // The reimbursee named on the link screen.
  ExpenseReimburseeView: {
    personId: "pii",
    name: "pii",
  },
  // GET /api/expense/finance-queue?tab=…: one record waiting on finance or the Board.
  // The row's reasons hold codes, fixed text and links. A failed intake's row also
  // carries the stored error text, `personal` like the ReceivedExpensePayload
  // column it comes from, because it can name a person.
  FinanceQueueRow: {
    expenseId: "internal",
    receiptId: "internal",
    vendorName: "internal",
    date: "internal",
    amountCents: "internal",
    currency: "internal",
    reasons: "internal",
    waitingSince: "internal",
    failureReason: "personal",
  },
  // GET /api/expense/finance-queue/counts: per tab, `{ actionable, total, byReason }`, never a person.
  FinanceQueueCounts: {
    expenses: "internal",
    toSign: "internal",
    accountHolds: "internal",
    quickbooks: "internal",
    board: "internal",
  },
  // GET /api/expense/expenses/[id]: one open queue reason on the expense, for the
  // viewer. `detail` can carry QuickBooks' last error text, so it is `personal`,
  // matching the flag detail it comes from.
  ExpenseQueueReason: {
    code: "internal",
    tab: "internal",
    actionable: "internal",
    amountCents: "internal",
    count: "internal",
    detail: "personal",
  },
  // GET /api/expense/expenses/[id]: why the expense's outcome email was not handed to the
  // email outbox. Raw error text, so `personal`: finance and the Board see it, a bucket
  // approver (`everyones:internal` only) does not.
  ExpenseOutcomeNoticeView: {
    failureReason: "personal",
  },
  // GET /api/expense/expenses/[id], on an expense with a signed note in lieu of a receipt: how
  // many notes the same person had approved in the last 12 months. It describes a person's
  // history, so `personal`: finance and the Board see it, a bucket approver does not.
  ExpenseEarlierNotes: {
    count: "personal",
  },
  // GET /api/expense/expenses/[id]: the QuickBooks entry the drift check expects for the
  // expense, for finance and the Board. `internal`, like the flag's `observed` it is compared with.
  ExpenseExpectedQbEntry: {
    key: "internal",
    amountCents: "internal",
    accounts: "internal",
    vendorId: "internal",
    txnDate: "internal",
  },
  // Expense list, queue and detail: the server's label for what an expense with an open hold waits on.
  ExpenseWaitingOn: {
    expenseId: "internal",
    label: "internal",
  },
} as const;

export const relations = {
  ExpenseLineSignoffStatus: {
    actions: { model: "ExpenseLineActionView", isList: true },
  },
  ExpenseCapitalSeedResult: {
    results: { model: "ExpenseCapitalSeedRow", isList: true },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {
  ExpenseQbCandidateView: ["totalCents"],
  FinanceQueueRow: ["vendorName", "amountCents"],
  ExpenseQueueReason: ["amountCents"],
  ExpenseExpectedQbEntry: ["amountCents"],
} as const;
