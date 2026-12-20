/**
 * Non-Prisma response models the bulk-donation library ships through handler()
 * (the catalogSyntheticClassifications.ts pattern).
 *
 * DonationNavCounts — the Finance tab badges: two scalar queue sizes, `public`
 * like every count model (no actor, no donor, no amount).
 *
 * InKindQueueItemView — one in-kind gift in the finance queue, from either source
 * (`receipt` or `manual`): waiting on its donor or waiting to be accepted. It
 * carries what the accept screen shows: receipt and join timestamps, the bucket,
 * the value and its lines, the uploader and recorder, when the donor was
 * replaced, the four accept warnings and the caller's conflict state, plus the
 * gift's queue state and what it waits on, its outcome and decision time, a
 * replay conflict, a bucket hold, each booking side's state, and its QuickBooks
 * match state with the note explaining it, all as `internal` facts. It carries
 * no donor field, so a donor name on the row is stripped from every view.
 *
 * InKindQueueLineView — one line of a queued gift: the item and its description,
 * its quantity, the value finance set, the value ops suggested, and the
 * QuickBooks account finance set by hand on a line no rule resolves (null until
 * then), all `internal`.
 *
 * InKindDecisionView — the reply to accepting, refusing or returning a gift:
 * which gift, the outcome, who decided and when, the bucket and the total value,
 * all `internal`. It names the decider by id and carries no donor.
 *
 * InKindBucketGiftView — one in-kind gift in a bucket the caller approves: what
 * was given, its value and date, all `internal`. It carries no donor field, so
 * a donor name on the row is stripped from every view, finance's included.
 *
 * InKindBucketGiftLineView — one line of that gift: item and its description,
 * quantity and value, all `internal`.
 *
 * InKindSettleResult — the reply to finance settling a receipt gift's replay
 * conflict: which gift, which kind, and when, all `internal`. It carries no
 * donor.
 *
 * InKindGiftDetailView — one in-kind gift on its own page, from either source:
 * its receipt or donation date, value and lines, the donor (`pii`), who
 * recorded it, its join, replay-conflict and decision timestamps, the bucket,
 * its queue state and what it waits on, each booking side's state, when its QuickBooks
 * post first failed and the last error (both null until it fails), and, for a gift
 * without a receipt, its inventory source key, when its goods loaded, and why
 * the last load failed, whether it met a capital threshold at accept (null
 * until then), and why its capital asset registration last failed
 * (`capitalLastError`, null unless stuck), the donor's email or the box that
 * says the donor has none and wants no gift receipt (`donorNoEmail`), and the
 * donor letter's state (`letterState`: not owed, waiting for the EIN, sending,
 * sent, stuck or dismissed) with why it is stuck (`letterFailureReason`, null
 * unless stuck). The donor fields, `donorEmail` included, are `pii`;
 * `capitalLastError` keeps its column's `personal` tier, and
 * `letterFailureReason`, an error's text, has that tier too; the rest are
 * `internal`.
 *
 * InKindGiftDetailLineView — one line of that gift: item and its description,
 * quantity, the value finance set, the value ops suggested, the QuickBooks
 * account finance set by hand (null until then), and finance's capital decision:
 * whether the line is capital, its depreciation years, its owning bucket, when
 * it was decided, and when the expense register issued its asset numbers (each
 * null until set), all `internal`. It carries no donor and no decider.
 *
 * InKindGiftEventView — one row of that gift's history: the event, who acted
 * and when, and its payload, all `internal`. In-kind event payloads carry
 * counts, totals, outcomes and bucket ids, never a donor field.
 *
 * InKindDonorEmailResult — the reply to finance correcting a gift donor's
 * email: which gift, its source, and the donor letter's state, all `internal`.
 * It carries no donor, the address included.
 *
 * ManualInKindRecordResult — the reply to recording a no-receipt in-kind
 * donation: its id and whether its goods loaded into inventory, both `internal`.
 *
 * Hand-authored, not generated: these describe API responses, not tables. This
 * is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  DonationNavCounts: {
    unassignedQueue: "public",
    disbursementHolds: "public",
  },
  InKindQueueItemView: {
    id: "internal",
    receiptId: "internal",
    receiptTotalCents: "internal",
    receiptDate: "internal",
    moneyReceivedAt: "internal",
    donorRecordedAt: "internal",
    source: "internal",
    budgetOwnerId: "internal",
    budgetOwnerName: "internal",
    bucketAssignedAt: "internal",
    totalValueCents: "internal",
    uploadedByUserId: "internal",
    recordedByUserId: "internal",
    donorReplacedAt: "internal",
    warnDonorSurnameMatch: "internal",
    warnDonorIsRecorder: "internal",
    warnLargeValue: "internal",
    warnDonorReplaced: "internal",
    callerConflicted: "internal",
    allFinanceConflicted: "internal",
    state: "internal",
    waitingOn: "internal",
    outcome: "internal",
    decidedAt: "internal",
    replayConflictAt: "internal",
    bucketHeld: "internal",
    revenueBooking: "internal",
    expenseBooking: "internal",
    donationDate: "internal",
    qbState: "internal",
    qbNote: "internal",
  },
  InKindQueueLineView: {
    id: "internal",
    gtin13: "internal",
    description: "internal",
    quantity: "internal",
    valueCents: "internal",
    suggestedValueCents: "internal",
    quickBooksAccountId: "internal",
  },
  InKindDecisionView: {
    id: "internal",
    source: "internal",
    giftId: "internal",
    outcome: "internal",
    decidedByUserId: "internal",
    decidedAt: "internal",
    budgetOwnerId: "internal",
    totalValueCents: "internal",
  },
  InKindBucketGiftView: {
    id: "internal",
    source: "internal",
    budgetOwnerId: "internal",
    donationDate: "internal",
    totalValueCents: "internal",
  },
  InKindBucketGiftLineView: {
    id: "internal",
    gtin13: "internal",
    description: "internal",
    quantity: "internal",
    valueCents: "internal",
  },
  InKindSettleResult: {
    id: "internal",
    kind: "internal",
    settledAt: "internal",
  },
  InKindGiftDetailView: {
    id: "internal",
    source: "internal",
    receiptId: "internal",
    receiptTotalCents: "internal",
    receiptDate: "internal",
    donationDate: "internal",
    moneyReceivedAt: "internal",
    recordedAt: "internal",
    recordedByUsername: "internal",
    donorFirstName: "pii",
    donorLastName: "pii",
    donorCompanyName: "pii",
    donorRecordedAt: "internal",
    donorReplacedAt: "internal",
    replayConflictAt: "internal",
    outcome: "internal",
    decidedAt: "internal",
    budgetOwnerId: "internal",
    budgetOwnerName: "internal",
    bucketHeld: "internal",
    bucketAssignedAt: "internal",
    totalValueCents: "internal",
    state: "internal",
    waitingOn: "internal",
    revenueBooking: "internal",
    expenseBooking: "internal",
    qbFirstFailedAt: "internal",
    qbLastError: "internal",
    qbFaultText: "finance",
    inventorySourceKey: "internal",
    inventoryLoadedAt: "internal",
    inventoryLoadFailureReason: "internal",
    capitalReviewNeeded: "internal",
    capitalLastError: "personal",
    donorEmail: "pii",
    donorNoEmail: "internal",
    letterState: "internal",
    letterFailureReason: "personal",
  },
  InKindGiftDetailLineView: {
    id: "internal",
    gtin13: "internal",
    description: "internal",
    quantity: "internal",
    valueCents: "internal",
    suggestedValueCents: "internal",
    quickBooksAccountId: "internal",
    isCapital: "internal",
    depreciationYears: "internal",
    capitalBucketId: "internal",
    capitalDecidedAt: "internal",
    registeredAt: "internal",
  },
  InKindGiftEventView: {
    id: "internal",
    eventType: "internal",
    actorUsername: "internal",
    occurredAt: "internal",
    payload: "internal",
  },
  InKindDonorEmailResult: {
    id: "internal",
    source: "internal",
    letterState: "internal",
  },
  ManualInKindRecordResult: {
    id: "internal",
    inventoryLoaded: "internal",
  },
} as const;

export const relations = {
  InKindQueueItemView: {
    lines: { model: "InKindQueueLineView", isList: true },
  },
  InKindBucketGiftView: {
    lines: { model: "InKindBucketGiftLineView", isList: true },
  },
  InKindGiftDetailView: {
    lines: { model: "InKindGiftDetailLineView", isList: true },
    events: { model: "InKindGiftEventView", isList: true },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {
  InKindQueueItemView: ["uploadedByUserId", "receiptTotalCents", "totalValueCents"],
  InKindQueueLineView: ["valueCents", "suggestedValueCents"],
  InKindDecisionView: ["totalValueCents"],
  InKindBucketGiftView: ["totalValueCents"],
  InKindBucketGiftLineView: ["valueCents"],
  InKindGiftDetailView: ["receiptTotalCents", "totalValueCents", "donorFirstName", "donorLastName", "donorCompanyName", "donorEmail"],
  InKindGiftDetailLineView: ["valueCents", "suggestedValueCents"],
} as const;
