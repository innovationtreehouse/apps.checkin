import type {
  DonorSink,
  OcrProvider,
  OutcomeMail,
  ReceiptConfig,
  ReceiptFileStore,
  MailboxReader,
  ReceiptHouseholds,
  ReceiptPersonIds,
  ReceiptAlerts,
  ReceiptPeople,
  ReceiptPersonNames,
  ReceiptProblemDismissals,
  ReceiptOrgDates,
  ReceiptReplies,
  ReceiptReimbursees,
  ReceiptPrincipal,
  ReceiptSink,
  PurchaseOutcomes,
  ReimbursementStatus,
  SubmitterConfirmations,
} from "./contract";
import { NotWiredError, callerId, defineRuntime } from "@checkin/component-kit";
import { DEFAULT_LIMITS, type ReceiptLimits } from "./lib/limits";

export { NotWiredError };

// Inert means queue, never pretend: unbound pushes throw so the receipt waits for a retry.
export const inertReceiptSink: ReceiptSink = {
  ingestReceipt: async () => {
    throw new NotWiredError("ReceiptSink (X6)");
  },
};

export const inertDonorSink: DonorSink = {
  recordInKindDonor: async () => {
    throw new NotWiredError("DonorSink.recordInKindDonor (X13)");
  },
  withdrawInKind: async () => {
    throw new NotWiredError("DonorSink.withdrawInKind (X13)");
  },
};

/** Never claims a payment: every receipt reads "not yet paid" until X12 is bound. */
export const inertReimbursementStatus: ReimbursementStatus = {
  forReceipts: async (receipts) => new Map(receipts.map((r) => [r.receiptId, { paidOn: null }])),
};

/** Knows nothing downstream: every finalized receipt reads as not yet received. */
export const inertPurchaseOutcomes: PurchaseOutcomes = {
  forReceipts: async () => new Map(),
};

/** Knows no expense: nothing waits on a submitter there, and a confirmation is not delivered. */
export const inertSubmitterConfirmations: SubmitterConfirmations = {
  awaiting: async () => [],
  awaitingFor: async () => [],
  confirm: async () => {
    throw new NotWiredError("SubmitterConfirmations.confirm");
  },
  confirmable: async () => [],
};

// The conflict check reads both: unbound, they refuse rather than clear a conflicted approver.
export const inertHouseholds: ReceiptHouseholds = {
  householdOf: async () => {
    throw new NotWiredError("ReceiptHouseholds.householdOf");
  },
};

export const inertPersonIds: ReceiptPersonIds = {
  liveIds: async () => {
    throw new NotWiredError("ReceiptPersonIds.liveIds");
  },
  storedIdsOf: async () => {
    throw new NotWiredError("ReceiptPersonIds.storedIdsOf");
  },
};

/** Knows nobody: every mailed receipt is held for finance. */
export const inertPeople: ReceiptPeople = {
  submitterByEmail: async () => null,
};

/** Knows no names: an uploader shows as unnamed until the host binds them. */
export const inertPersonNames: ReceiptPersonNames = {
  namesOf: async () => new Map(),
};

/** Knows nobody: only the uploader can be reimbursed until the host binds its people. */
export const inertReimbursees: ReceiptReimbursees = {
  search: async () => [],
  byId: async () => null,
  withoutAccount: async () => [],
  named: async () => [],
  addNonMemberAdult: async () => {
    throw new Error("No people directory is bound to add a person");
  },
};

/** Logs the alert: nothing reaches finance until the host binds alerts. */
export const inertAlerts: ReceiptAlerts = {
  mailHoldCeilingReached: async (event) => {
    console.warn("[receipt] mail hold ceiling reached; finance alerts are not bound:", event);
  },
  mailSenderCapReached: async (event) => {
    console.warn("[receipt] a mail sender reached their waiting cap; finance alerts are not bound:", { waiting: event.waiting, cap: event.cap });
  },
  mailAgingOut: async (event) => {
    console.warn("[receipt] mail is leaving the window unread; finance alerts are not bound:", event);
  },
};

/** Knows no dismissals: every item stays listed. */
export const inertProblemDismissals: ReceiptProblemDismissals = {
  withoutDismissed: async (_step, items) => items,
};

/** Knows no org time zone: writes the UTC day. */
export const inertOrgDates: ReceiptOrgDates = {
  day: async (at) => at.toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" }),
  today: async () => new Date().toISOString().slice(0, 10),
  timeZone: async () => "UTC",
};

export const inertOcr: OcrProvider = {
  extract: async () => ({ success: false, kind: "settings", error: "OCR is not configured" }),
};

export const inertFileStore: ReceiptFileStore = {
  put: async () => {
    throw new NotWiredError("ReceiptFileStore.put");
  },
  get: async () => {
    throw new NotWiredError("ReceiptFileStore.get");
  },
  delete: async () => {
    throw new NotWiredError("ReceiptFileStore.delete");
  },
};

export const receiptRuntime = defineRuntime<ReceiptConfig, ReceiptPrincipal>("receipt");
const requireRuntime = receiptRuntime.require;

export const configureReceipt = receiptRuntime.configure;

export const getOrgId = receiptRuntime.getOrgId;

export function limits(): ReceiptLimits {
  return { ...DEFAULT_LIMITS, ...requireRuntime().limits };
}

export function ports(): Required<Omit<ReceiptConfig, "auth" | "org" | "limits" | "rawMailRetentionDays" | "fiscalYearEndMonth" | "mailbox" | "replies" | "outcomeMail" | "fileStore">> {
  const r = requireRuntime();
  return {
    receiptSink: r.receiptSink ?? inertReceiptSink,
    donorSink: r.donorSink ?? inertDonorSink,
    reimbursementStatus: r.reimbursementStatus ?? inertReimbursementStatus,
    submitterConfirmations: r.submitterConfirmations ?? inertSubmitterConfirmations,
    purchaseOutcomes: r.purchaseOutcomes ?? inertPurchaseOutcomes,
    households: r.households ?? inertHouseholds,
    personIds: r.personIds ?? inertPersonIds,
    ocr: r.ocr ?? inertOcr,
    people: r.people ?? inertPeople,
    personNames: r.personNames ?? inertPersonNames,
    reimbursees: r.reimbursees ?? inertReimbursees,
    alerts: r.alerts ?? inertAlerts,
    problemDismissals: r.problemDismissals ?? inertProblemDismissals,
    orgDates: r.orgDates ?? inertOrgDates,
  };
}

export function fileStore(): ReceiptFileStore {
  return requireRuntime().fileStore ?? inertFileStore;
}

/** The receipt mailbox, or null when mail intake is unbound. */
export function mailbox(): MailboxReader | null {
  return requireRuntime().mailbox ?? null;
}

/** Days a captured message's raw copy is kept before the store expires it. */
export function rawMailRetentionDays(): number {
  return requireRuntime().rawMailRetentionDays;
}

/** The month (1–12) whose last day ends the fiscal year. */
export function fiscalYearEndMonth(): number {
  return requireRuntime().fiscalYearEndMonth;
}

/** The host's mail out for acknowledgements, or null when unbound. */
export function replies(): ReceiptReplies | null {
  return requireRuntime().replies ?? null;
}

/** The host's mail out for purchase outcomes, or null when unbound. */
export function outcomeMail(): OutcomeMail | null {
  return requireRuntime().outcomeMail ?? null;
}

export { callerId };

/** The authenticated actor, or a 401 when there is none or it has no integer id. */
export const requireActor = receiptRuntime.getPrincipal;
