// Ports the host (checkin-app) binds via configureExpense(). Every port has an inert adapter
// here; an unbound port behaves as that adapter, so nothing reaches another library, checkin
// or QuickBooks until the host binds it.
import { z } from "zod";
import { NotWiredError, ServiceError, type OrgIdentity } from "@checkin/component-kit";
import type { QbKey, QboAccountList, QuickBooksClient } from "@checkin/quickbooks";
import {
  CatalogCategorySchema,
  CatalogSubcategorySchema,
  ItemInfoSchema,
  ItemNameArraySchema,
  LookupResultArraySchema,
} from "./lib/catalog-schemas";

export type { OrgIdentity };

/** The acting checkin person, from the session. Ids in a payload never stand in for this. */
export interface ExpensePrincipal {
  id: number;
  name: string | null;
  isFinance: boolean;
  isBoard: boolean;
}

// ── Budget-owner buckets ──────────────────────────────────────────────────────

/** A budget-owner bucket (checkin's BudgetOwner). */
export interface OwnerInfo {
  id: number;
  name: string;
  archivedAt: Date | null;
  /** The bucket's QuickBooks Class; an expense line in a bucket without one is not posted. */
  quickBooksClassId: string | null;
}

/** Read-only list of checkin's budget-owner buckets. Same port income and bulk donation declare. */
export interface OwnerDirectory {
  list(): Promise<OwnerInfo[]>;
}

export const inertOwnerDirectory: OwnerDirectory = { list: async () => [] };

/** A bucket's approvers: its owner and treasurers; none for an org-level bucket. */
export interface BucketApprovers {
  orgLevel: boolean;
  approvers: number[];
  /** The bucket's owner, eligible to sign or not; null for an org-level bucket or one without an owner. */
  owner: number | null;
}

/**
 * Who may fill a sign-off seat, read from checkin's roles, programs and households. Person ids
 * are checkin Person.id.
 */
export interface SignoffDirectory {
  bucketApprovers(bucketId: number): Promise<BucketApprovers>;
  /** The buckets whose approvers (owner or treasurer) include this person. */
  bucketsApprovedBy(personId: number): Promise<number[]>;
  financeHolders(): Promise<number[]>;
  boardMembers(): Promise<number[]>;
  /** Everyone in the given people's households. */
  householdOf(personIds: number[]): Promise<number[]>;
  /** Each given person's household, as householdOf([id]) reads it; an unknown id is left out. */
  householdsOf(personIds: number[]): Promise<Map<number, number[]>>;
  /** Everyone in the person's household, merged-away people included: the people whose household the person shares. */
  householdIds(personId: number): Promise<number[]>;
  /** Whether the id names a checkin Person. */
  personExists(personId: number): Promise<boolean>;
  /** The live Person each id resolves to: itself when live, its merge survivor when merged away, else null. */
  liveIds(personIds: number[]): Promise<Map<number, number | null>>;
  /** Every id a row may hold for a live person: their own and each id merged into them. */
  storedIdsOf(personId: number): Promise<number[]>;
  /** Whether the person holds an org membership (reimbursing a non-member takes a Board approver). */
  isOrgMember(personId: number): Promise<boolean>;
  /** The given people who have no account to sign in with; a Board member confirms only for them. */
  withoutAccount(personIds: number[]): Promise<number[]>;
  /** Whether the person is a known adult; only an adult is reimbursed. */
  isAdult(personId: number): Promise<boolean>;
  /** Live known adults whose name contains `query`, by name, at most `limit` of them. */
  searchAdults(query: string, limit: number): Promise<Array<{ personId: number; name: string }>>;
  /**
   * Live people whose whole name is `name`, ignoring case and extra spaces. `isAdult` is false
   * when no age is on file; a known child is left out.
   */
  possibleAdultsNamed(name: string): Promise<Array<{ personId: number; name: string; isAdult: boolean }>>;
  /** Adds a non-member adult known only by name, in a household of their own, audited as added by `actorId`; returns their Person.id. */
  addNonMemberAdult(name: string, actorId: number): Promise<number>;
}

/** Nobody approves, holds a role or is conflicted: no seat can be filled and nothing auto-approves. */
export const inertSignoffDirectory: SignoffDirectory = {
  bucketApprovers: async () => ({ orgLevel: false, approvers: [], owner: null }),
  bucketsApprovedBy: async () => [],
  financeHolders: async () => [],
  boardMembers: async () => [],
  householdOf: async () => [],
  householdsOf: async () => new Map(),
  householdIds: async () => [],
  personExists: async () => false,
  liveIds: async (personIds) => new Map(personIds.map((id) => [id, null])),
  storedIdsOf: async (personId) => [personId],
  isOrgMember: async () => false,
  withoutAccount: async () => [],
  isAdult: async () => false,
  searchAdults: async () => [],
  possibleAdultsNamed: async () => [],
  addNonMemberAdult: async () => {
    throw new Error("No people directory is bound to add a person");
  },
};

// ── X3: catalog reads ─────────────────────────────────────────────────────────

export type CatalogCategory = z.infer<typeof CatalogCategorySchema>;
export type CatalogSubcategory = z.infer<typeof CatalogSubcategorySchema>;
export type ItemInfo = NonNullable<z.infer<typeof ItemInfoSchema>>;
export type ItemName = z.infer<typeof ItemNameArraySchema>[number];
export type LookupResult = z.infer<typeof LookupResultArraySchema>[number];

export interface LookupEntry {
  index: number;
  partNumber?: string | null;
  manufacturer?: string | null;
  description?: string | null;
}

/** In-process read of the global catalog. Responses are parsed by the caller (lib/catalog.ts). */
export interface CatalogReader {
  listCategories(): Promise<unknown>;
  listSubcategories(): Promise<unknown>;
  getItem(gtin13: string): Promise<unknown>;
  getActiveItem(gtin13: string): Promise<unknown>;
  getItemNames(gtin13s: string[]): Promise<unknown>;
  lookupItems(retailer: string, lookups: LookupEntry[]): Promise<unknown>;
}

const catalogNotWired = (method: string) => async (): Promise<never> => {
  throw new NotWiredError(`CatalogReader.${method}`);
};

/** An unbound catalog says so rather than answer "no match"; its callers record "catalog not connected". */
export const inertCatalogReader: CatalogReader = {
  listCategories: catalogNotWired("listCategories"),
  listSubcategories: catalogNotWired("listSubcategories"),
  getItem: catalogNotWired("getItem"),
  getActiveItem: catalogNotWired("getActiveItem"),
  getItemNames: catalogNotWired("getItemNames"),
  lookupItems: catalogNotWired("lookupItems"),
};

// ── S5: catalog org events ────────────────────────────────────────────────────

/** One catalog OrgEvent row as the catalog's post-commit call-out and catch-up hand it over. */
export const CatalogOrgEventSchema = z.object({
  id: z.number().int().positive(),
  orgId: z.string(),
  eventType: z.string(),
  payload: z.unknown(),
  createdAt: z.coerce.date(),
});
export type CatalogOrgEvent = z.infer<typeof CatalogOrgEventSchema>;

/** A page of the org's catalog events after an id, oldest first; read by the catch-up sweep. */
export interface CatalogEventSource {
  eventsSince(orgId: string, afterId: number): Promise<unknown[]>;
}

/** An unbound event source says so rather than answer "no events". */
export const inertCatalogEventSource: CatalogEventSource = {
  eventsSince: async () => {
    throw new NotWiredError("CatalogEventSource.eventsSince");
  },
};

// ── QuickBooks (QB-1 readers, QB-2 writer) ────────────────────────────────────

/** A QuickBooks Purchase or Bill, reduced to what matching needs. `txnDate` is YYYY-MM-DD. */
export interface QbTxn {
  id: string;
  txnDate: string;
  totalCents: number;
  accountRef: string | null;
  vendorRef: string | null;
}

export interface QbBillPayment {
  id: string;
  txnDate: string;
  billIds: string[];
}

/** A Bill's paid state: `balance` 0 means paid (null = not reported); `paymentIds` are its linked BillPayments. */
export interface QbBillBalance {
  id: string;
  txnDate: string;
  balance: number | null;
  paymentIds: string[];
}

/** Windowed and by-id QuickBooks readers; nothing reads QuickBooks since a date. */
export interface QbReader {
  purchasesBetween(from: string, to: string): Promise<QbTxn[]>;
  billsBetween(from: string, to: string): Promise<QbTxn[]>;
  billPaymentsBetween(from: string, to: string): Promise<QbBillPayment[]>;
  purchasesByIds(ids: string[]): Promise<QbTxn[]>;
  billsByIds(ids: string[]): Promise<QbBillBalance[]>;
  billPaymentsByIds(ids: string[]): Promise<{ id: string; txnDate: string }[]>;
}

/**
 * Thrown by a QbReader while QuickBooks is off, so "not connected" never reads as "no entries".
 * A 503 ServiceError: routes recognise it by ServiceError's brand, since the reader is bound in
 * a different chunk from the routes and `instanceof` fails across them.
 */
export class QuickBooksNotConnectedError extends ServiceError {
  constructor() {
    super(503, "QuickBooks is not connected");
    this.name = "QuickBooksNotConnectedError";
  }
}

const notConnected = async (): Promise<never> => {
  throw new QuickBooksNotConnectedError();
};

export const inertQbReader: QbReader = {
  purchasesBetween: notConnected,
  billsBetween: notConnected,
  billPaymentsBetween: notConnected,
  purchasesByIds: notConnected,
  billsByIds: notConnected,
  billPaymentsByIds: notConnected,
};

/**
 * The QuickBooks ids an expense entry is booked against: the payment account of a Purchase and
 * the reimbursee's vendor on a Bill. A candidate must carry the same id; null means unknown, and
 * then nothing matches.
 */
export interface QbRefs {
  paymentAccountId(): Promise<string | null>;
  vendorIdFor(personId: number): Promise<string | null>;
}

export const inertQbRefs: QbRefs = {
  paymentAccountId: async () => null,
  vendorIdFor: async () => null,
};

/** A QuickBooks Vendor offered to finance for a reimbursee. */
export interface QbVendorOption {
  id: string;
  displayName: string;
}

/** Finance's Vendor reads and create, on a live QuickBooks connection. */
export interface QbVendorClient {
  /** Active Vendors whose name contains the text. */
  search(text: string): Promise<QbVendorOption[]>;
  byId(id: string): Promise<QbVendorOption | null>;
  /** An existing Vendor with that name is returned (`created: false`), not created again. */
  findOrCreate(name: string, key: QbKey): Promise<QbVendorOption & { created: boolean }>;
}

/** The connection, or null while QuickBooks is off for this deployment. */
export interface QbVendors {
  open(): Promise<QbVendorClient | null>;
}

export const inertQbVendors: QbVendors = { open: async () => null };

export const inertQbAccounts: QboAccountList = notConnected;

/** Display names of checkin people. */
export interface PeopleDirectory {
  /** A live person's name; null when unknown. */
  nameOf(personId: number): Promise<string | null>;
}

export const inertPeopleDirectory: PeopleDirectory = { nameOf: async () => null };

/** Rows keyed by model name, as they go into or come out of the outbound gateway. */
export type OutboundBag = Record<string, unknown>;

/**
 * The host's outbound gateway: strips `bag` to the surface's declared tiers, and `send` sees only
 * the stripped rows. Every QuickBooks write is built inside `send`.
 */
export type Outbound = <T>(surface: string, bag: OutboundBag, send: (stripped: OutboundBag) => Promise<T>) => Promise<T>;

export const inertOutbound: Outbound = async (surface) => {
  throw new Error(`no outbound gateway is bound: nothing is sent to ${surface}`);
};

/**
 * QB-2 posting: the host's QuickBooks client (the create-only writer lives in
 * `@checkin/quickbooks`) and the card or bank account a non-reimbursement expense is paid from.
 */
export interface ExpensePosting {
  client: QuickBooksClient;
  paymentAccountId: string;
  paymentType: "Cash" | "CreditCard";
  /** The account an expense's tip books to, from the books map; null while finance has not picked one. */
  tipAccountId: string | null;
  /** The account an expense's fee books to, from the books map; null while finance has not picked one. */
  feeAccountId: string | null;
  /** The client talks to the production QuickBooks API. Outside prod only an isTestData expense from a "TEST-" vendor posts; prod never posts one. */
  prod: boolean;
  /** Tells finance the daily orphan sweep read a full page, so some entries went unchecked. */
  sweepIncomplete(event: { orgId: string; since: Date }): Promise<void>;
}

// ── Surfaces expense exports to other libraries (bound by the host into theirs) ─

/** S2 callee: the orchestrator hands a completed receipt's money side to expense. */
export interface ExpenseIntake {
  /** "accepted": stored, but the expense is not built yet; expense owns it from here. */
  receive(receipt: unknown): Promise<{ receiptId: string; status: "created" | "already_applied" | "accepted" }>;
}

/** Who is reimbursed: a Person on file, or a non-member adult added by name, once a name already on file is acknowledged. */
export type ReimburseeChoice = { personId: number } | { newPerson: { name: string; acknowledgeSameName?: boolean } };

/** FINANCE names the Person owed a reimbursement whose receipt did not carry one. */
export type SetReimbursee = (orgId: string, expenseId: string, choice: ReimburseeChoice, principal: ExpensePrincipal) => Promise<void>;

/**
 * X12 callee: when QuickBooks recorded each receipt's reimbursement as paid; null = not yet.
 * A backfilled receipt names the hand-booked transaction it matched (`qbEntity` + `qbTxnId`).
 * `statusUnavailable` marks an expense finance skipped: the app holds no entry to read a payment from.
 */
export interface ReimbursementStatus {
  forReceipts(receipts: unknown): Promise<Map<string, { paidOn: string | null; statusUnavailable?: boolean }>>;
}

/**
 * Receipt callee: the reimbursement submitter's signature, recorded on the expense from the person
 * reimbursed's confirmation of the receipt (a Board member's on their behalf when they have no
 * account), and given again after a finance change clears it.
 */
export interface SubmitterConfirmations {
  awaiting(): Promise<Array<{ receiptId: string; reimburseePersonId: number; changedFields: string[] }>>;
  awaitingFor(reimburseePersonIds: number[]): Promise<Array<{ receiptId: string; reimburseePersonId: number; changedFields: string[] }>>;
  confirm(receiptId: string, reimburseePersonId: number, signer: { id: number; name: string | null }, reason: string | null): Promise<boolean>;
  confirmable(receiptIds: string[], signerUserId: number): Promise<string[]>;
}

/** Where each receipt's expense stands, as its uploader and reimbursee read it. */
export type ExpenseOutcomeStatus =
  | "awaiting_confirmation"
  | "awaiting_approval"
  | "exception"
  | "with_finance"
  | "line_rejected"
  | "complete"
  /** Finance closed it without saying it is in QuickBooks by hand. */
  | "not_posted"
  | "backfill";

/** Receipt callee: each named receipt's expense outcome; a receipt with no expense is left out. */
export interface ExpenseOutcomes {
  forReceipts(receiptIds: unknown): Promise<Map<string, { status: ExpenseOutcomeStatus; notes: string[] }>>;
}

/**
 * An expense outcome the receipt's uploader, and the person reimbursed when different, are each emailed
 * once; or a confirmation the person reimbursed is asked for, or reminded of, which goes to them alone.
 */
export interface OutcomeNotice {
  receiptId: string;
  outcome: "expense_line_rejected" | "reimbursement_complete" | "confirmation_requested" | "confirmation_reminder";
  uploaderPersonId: number;
  reimburseePersonId: number | null;
  retailer: string | null;
  receiptDate: string | null;
}

/** The host's mail out, for purchase outcomes. */
export interface OutcomeMail {
  /**
   * Hands one notice for one recipient to the host's email outbox, which sends it and lists a
   * failed send as stuck. A second hand-over under the same `idempotencyKey` writes nothing.
   * Rejects when it could not be handed over.
   */
  post(notice: OutcomeNotice, to: "uploader" | "reimbursee", idempotencyKey: string): Promise<void>;
}

/** The org's money thresholds, in cents. Read and updated through services/settingsService. */
export interface ExpenseSettings {
  capitalReviewEnabled: boolean;
  /** Null while unset. */
  capitalTotalThresholdCents: number | null;
  capitalLineItemThresholdCents: number | null;
  boardReviewTotalCents: number;
  everydayTotalLimitCents: number;
  everydayItemLimitCents: number;
  qbMatchWindowDays: number;
  qbMaxCreatesPerRun: number;
  qbMaxCreatesPerDay: number;
  /** Days a record may wait to post to QuickBooks, in any lane, before finance is warned. */
  qbWaitWarningDays: number;
}

// ── Route factories (mounted by the host under its handler()) ──────────────────

/** The slice of a route context a factory consumes: request + path params. */
export interface ExpenseRouteCtx {
  req: Request;
  params: Record<string, string>;
  /** The caller; the host refuses a request with none before the route runs. */
  principal: ExpensePrincipal;
}

/** A route factory's body: parse → service → model bag (stripped by the host). */
export type ExpenseBag = Record<string, unknown>;
export type ExpenseRouteHandler = (ctx: ExpenseRouteCtx) => Promise<ExpenseBag>;
