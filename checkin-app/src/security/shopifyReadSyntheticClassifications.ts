/**
 * Non-Prisma response models the Shopify-mirror routes (/api/finance-ops/payments/*,
 * /api/finance-ops/s-read/*) ship through handler() — the
 * catalogSyntheticClassifications.ts pattern.
 *
 * These are computed shapes (the payment queue joins checkin rows to live mirror
 * amounts; the match audit and diagnose reports are built in code), and handler()'s
 * stripper drops any bag key that isn't a known model. Everything is `internal`
 * (board bookkeeping) except contact data: the payment queue's family email and the
 * buyer email in a queue row's order panel are `pii`, like Person.email, so they leave
 * under the queue's existing pii grant and no other; the match audit's buyer email is
 * `personal`, like the ShopOrder.customerEmail column it is copied from.
 *
 * Hand-authored, not generated: it describes API responses, not tables. This is a
 * security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  // One row of the board's payment-exception queue.
  PaymentQueueRow: {
    id: "internal",
    kind: "internal",
    severity: "internal",
    status: "internal",
    shopifyOrderId: "internal",
    processId: "internal",
    programId: "internal",
    personId: "internal",
    detectedAt: "internal",
    familyName: "internal",
    familyEmail: "pii",
    programName: "internal",
    detail: "internal",
    // The board member handling a claimed problem, and since when.
    claimedByName: "internal",
    claimedAt: "internal",
    // The order's Shopify name, e.g. "#1042".
    orderName: "internal",
    // Why the problem was raised, in plain words.
    reason: "internal",
    // True when `reason` was worked out when the page loaded and rests on the app's state now.
    reasonAsOfNow: "internal",
    // True when the own-household rule bars the viewer from acting on the problem;
    // null when the order behind it couldn't be read, so the answer isn't known.
    ownHousehold: "internal",
  },
  // The order behind a queue row, read from the mirror when the page loads.
  PaymentQueueOrder: {
    customerEmail: "pii",
    processedAt: "internal",
  },
  // A cart attribute on that order. The checkout signature's value is never sent.
  PaymentQueueOrderAttribute: {
    key: "internal",
    value: "internal",
  },
  // A line on that order, with what the app sells its variant as.
  PaymentQueueOrderLine: {
    title: "internal",
    quantity: "internal",
    currentQuantity: "internal",
    variantId: "internal",
    sellsAs: "internal",
  },
  // Another order from the same buyer email or for the same variant.
  PaymentQueueRelatedOrder: {
    legacyId: "internal",
    name: "internal",
    processedAt: "internal",
    financialStatus: "internal",
    totalCents: "internal",
    totalRefundedCents: "internal",
    cancelledAt: "internal",
    sameEmail: "internal",
    sameVariant: "internal",
  },
  // The live mirror amounts on a queue row (shop_order).
  PaymentQueueLiveOrder: {
    financialStatus: "internal",
    totalCents: "internal",
    totalRefundedCents: "internal",
    cancelledAt: "internal",
  },
  // `{ scheduled, running, laterRepair }` from GET /api/finance-ops/s-read/sync/status: the
  // latest finished daily read, a daily read still running after it, and the latest repair
  // that finished after it. All three are SyncRun rows.
  SReadSyncStatus: {},
  // `{ success }` from POST /api/finance-ops/s-read/sync.
  SReadSyncTrigger: {
    success: "internal",
  },
  // The counts from POST /api/finance-ops/payments/reconcile (runReconcile's result).
  PaymentReconcileRun: {
    configured: "internal",
    ordersScanned: "internal",
    reversalsRaised: "internal",
    failed: "internal",
  },
  // One step of the s-read wiring diagnosis.
  SReadDiagnoseStep: {
    id: "internal",
    ok: "internal",
    detail: "internal",
    code: "internal",
  },
  // The match-audit report (lib/finance/matchAudit.ts MatchAuditResult).
  MatchAuditReport: {
    configured: "internal",
    configuredVariants: "internal",
  },
  MatchAuditVariantCoverage: {
    lines: "internal",
    withVariant: "internal",
  },
  MatchAuditOrderRow: {
    bucket: "internal",
    orderLegacyId: "internal",
    name: "internal",
    customerEmail: "personal",
    financialStatus: "internal",
    totalCents: "internal",
    discountCodes: "internal",
    expected: "internal",
  },
  MatchAuditMembershipRow: {
    bucket: "internal",
    processId: "internal",
    membershipId: "internal",
    householdName: "internal",
    shopifyOrderId: "internal",
    manualPaymentByName: "internal",
  },
  MatchAuditEnrollmentRow: {
    bucket: "internal",
    programId: "internal",
    programName: "internal",
    personId: "internal",
    personName: "internal",
    shopifyOrderId: "internal",
    compedByName: "internal",
  },
  // `{ tracked }` from POST /api/finance-ops/s-read/match-audit/track.
  MatchAuditTrackResult: {
    tracked: "internal",
  },
} as const;

export const relations = {
  PaymentQueueRow: {
    live: { model: "PaymentQueueLiveOrder", isList: false },
    order: { model: "PaymentQueueOrder", isList: false },
  },
  PaymentQueueOrder: {
    attributes: { model: "PaymentQueueOrderAttribute", isList: true },
    lines: { model: "PaymentQueueOrderLine", isList: true },
    relatedOrders: { model: "PaymentQueueRelatedOrder", isList: true },
  },
  SReadSyncStatus: {
    scheduled: { model: "SyncRun", isList: false },
    running: { model: "SyncRun", isList: false },
    laterRepair: { model: "SyncRun", isList: false },
  },
  MatchAuditReport: {
    variantCoverage: { model: "MatchAuditVariantCoverage", isList: false },
    orders: { model: "MatchAuditOrderRow", isList: true },
    memberships: { model: "MatchAuditMembershipRow", isList: true },
    enrollments: { model: "MatchAuditEnrollmentRow", isList: true },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {
  PaymentQueueRow: ["familyName", "familyEmail"],
  PaymentQueueLiveOrder: ["totalCents", "totalRefundedCents"],
  PaymentQueueOrder: ["customerEmail"],
  PaymentQueueRelatedOrder: ["totalCents", "totalRefundedCents"],
  MatchAuditOrderRow: ["customerEmail", "totalCents", "discountCodes"],
  MatchAuditMembershipRow: ["householdName", "manualPaymentByName"],
  MatchAuditEnrollmentRow: ["personName"],
} as const;
