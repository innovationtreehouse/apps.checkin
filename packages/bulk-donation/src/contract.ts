// Ports the host (checkin-app) binds via configureBulkDonation(). The library never imports the
// host or another library; every crossing is one of these, bound once at boot.
import { z } from "zod";
import type { OnFailure, OrgIdentity } from "@checkin/component-kit";
import type { BooksMap, BooksMapRole, QboAccountList, QuickBooksClient } from "@checkin/quickbooks";
import type { ResolvedInventoryDelta } from "@checkin/receipt-types";

/** The acting host user, projected to what rows stamp (actor ids and usernames). */
export interface BulkDonationPrincipal {
  id: number;
  name: string | null;
}

export interface BulkDonationAuth {
  /** The current host user, or null when unauthenticated. */
  getPrincipal(): Promise<BulkDonationPrincipal | null>;
}

export type { OrgIdentity };

/** A budget-owner bucket (checkin's BudgetOwner). Same shape income declares. */
export interface OwnerInfo {
  id: number;
  name: string;
  archivedAt: Date | null;
  /** The bucket's QuickBooks Class; a booked gift line carries it. */
  quickBooksClassId?: string | null;
}

/** Read-only list of checkin's budget-owner buckets. */
export interface OwnerDirectory {
  list(): Promise<OwnerInfo[]>;
}

/** The in-kind donor entered at receipt upload (X13). Never null: upload requires a donor. */
export { InKindDonorSchema, InKindDonorEntrySchema, type InKindDonor } from "@checkin/receipt-types";

/** A catalog item as the no-receipt in-kind picker shows it (X10). */
export const CatalogItemSummarySchema = z.object({
  gtin13: z.string(),
  name: z.string(),
});
export type CatalogItemSummary = z.infer<typeof CatalogItemSummarySchema>;

/** X10: donations → catalog, item search and lookup for the no-receipt picker. */
export interface CatalogLookup {
  search(query: string): Promise<CatalogItemSummary[]>;
  getItem(gtin13: string): Promise<CatalogItemSummary | null>;
}

/**
 * X11: donations → local-inventory apply. `delta.receiptId` carries the per-source key
 * `donation:<id>` (see inventorySourceKey), which the callee's apply guard is idempotent on.
 */
export interface InventoryApply {
  apply(delta: ResolvedInventoryDelta): Promise<void>;
  /** Why the last load under this source key failed; null once it loads, or if it never failed. */
  failureReason(sourceKey: string): Promise<string | null>;
}

/** Per-source idempotency key for X11, beside the receipt pipeline's `receipt:<id>`. */
export function inventorySourceKey(inKindDonationId: number): string {
  return `donation:${inKindDonationId}`;
}

/**
 * What the in-kind drain books with: checkin's one guarded client (null while the guard keeps
 * QuickBooks off) and the books map, which names every account an in-kind journal entry uses.
 */
export interface InKindQbPosting {
  client(): Promise<QuickBooksClient | null>;
  booksMap: BooksMap;
  /** Tells finance the daily orphan sweep read a full page, so some JournalEntries went unchecked. */
  sweepIncomplete(event: { orgId: string; since: Date }): Promise<void>;
}

/** One deposit line: a gift or match line on its rule's QuickBooks account, net of its fees, and the gift's bucket (null at organization level). */
export type DonationDepositLine = {
  accountId: string;
  budgetOwnerId: number | null;
  amountCents: number;
  description?: string;
};

/** The deposit a completed disbursement should land as; income books or matches it. */
export type DonationExpectedDeposit = {
  /** YYYY-MM-DD. */
  txnDate: string;
  netCents: number;
  bankRole: BooksMapRole;
  lines: DonationDepositLine[];
  memo?: string;
};

/** A completed disbursement the daily job could not hand to income, and why in plain words. */
export type DepositHandOverFailure = { disbursementId: string; reason: string };

/** What income made of a disbursement's deposit. */
export type DonationDepositStatus =
  | { state: "waiting" }
  | { state: "booked" | "matched"; depositId: string; txnDate: string | null; totalCents: number | null }
  | { state: "with_finance"; kind: string | null; note: string | null }
  | { state: "drifted"; note: string | null }
  | { state: "dismissed"; reason: string | null };

/**
 * Income, which books and matches every deposit. Donation hands each completed disbursement over
 * after its own commit, re-sends any income does not know, and reads back what became of it.
 * Outside prod only a disbursement whose id starts with "TEST-" is handed over; prod never hands one over.
 */
export interface IncomeDeposits {
  expectDeposit(orgId: string, disbursementId: string, expected: DonationExpectedDeposit): Promise<unknown>;
  /** Per disbursement id; an id income has no row for is absent. */
  depositStatus(orgId: string, disbursementIds: string[]): Promise<Record<string, DonationDepositStatus>>;
  /** Tells finance about completed disbursements the daily job could not hand over; false when the alert was not sent. */
  handOverFailing(failures: DepositHandOverFailure[]): Promise<boolean>;
  prod: boolean;
}

/**
 * Who may decide an in-kind gift, read from checkin's roles, programs and households. Person ids
 * are checkin Person.id.
 */
export interface InKindDirectory {
  financeHolders(): Promise<number[]>;
  boardMembers(): Promise<number[]>;
  /** Each person's household member ids, the person included, read in one batch. */
  householdsOf(personIds: number[]): Promise<Map<number, number[]>>;
  /** For each check, whether anyone in the person's household, the person included, has that surname; one batch. */
  householdsSharingSurname(checks: { personId: number; lastName: string }[]): Promise<boolean[]>;
  /** The buckets whose approvers (owner and treasurers) include this person. */
  bucketsApprovedBy(personId: number): Promise<number[]>;
  /** The expense library's large-spend amount; a gift valued at or over it warns its decider. */
  largeValueCents(): Promise<number>;
}

/** A line's capital decision as the expense library's review reads and writes it; null until designated. */
export interface CapitalLine {
  id: number;
  isCapital: boolean | null;
  budgetOwnerId: number | null;
  depreciationYears: number | null;
}

export type CapitalStep = "designated" | "period_set";

/** The gift's lines bound inside its own transaction; the review writes each line through it. */
export interface CapitalLineStore {
  lines(): Promise<CapitalLine[]>;
  save(step: CapitalStep, line: CapitalLine & { isCapital: boolean }, before: CapitalLine): Promise<void>;
  afterStep(step: CapitalStep): Promise<void>;
}

/** The purchase routes' inputs, taken unchanged. */
export interface CapitalDesignation {
  lineItems: { lineItemId: number; isCapital: boolean; capitalBudgetOwnerId?: number | null; depreciationYears?: number | null }[];
}
export interface CapitalPeriodItem {
  lineItemId: number;
  depreciationYears: number;
  budgetOwnerId: number;
  seededAssetNumbers?: string[];
}
export interface CapitalPeriods {
  items: CapitalPeriodItem[];
}

/** The expense library's capital review, the one implementation a purchase also runs. */
export interface CapitalReview {
  designationInput: z.ZodType<CapitalDesignation>;
  periodInput: z.ZodType<CapitalPeriods>;
  designate(store: CapitalLineStore, input: CapitalDesignation): Promise<void>;
  setPeriod(store: CapitalLineStore, input: CapitalPeriods, register: (line: CapitalLine & { isCapital: boolean }, item: CapitalPeriodItem) => Promise<void>): Promise<void>;
}

/** A gift line as the threshold test takes it: what it books at, and how many units. */
export interface CapitalCostLine {
  costCents: number;
  quantity: number;
}

/** A capital gift line as the register takes it. */
export interface CapitalAssetLine extends CapitalCostLine {
  giftSource: "receipt" | "manual";
  giftId: number;
  giftLineId: number;
  description: string;
  acquisitionDate: string | null;
  depreciationYears: number;
}

/** Donations → the expense library's capital thresholds, review and register, for donated equipment. */
export interface InKindCapital {
  /** Whether an accepted gift meets a capital threshold, tested as a purchase is. */
  reviewNeeded(orgId: string, gift: { totalCents: number; lines: CapitalCostLine[] }): Promise<boolean>;
  review: CapitalReview;
  /** Mints one asset per unit of the line; a repeat for the same line returns the same numbers. */
  register(orgId: string, line: CapitalAssetLine): Promise<string[]>;
}

/** One donated part to resolve: the gift line, its GTIN-13, and whether capital review made it an asset. */
export interface DonatedPart {
  lineId: number;
  gtin13: string;
  isCapital: boolean;
}

/** Donations → the expense library's account rules: each part's account, or why none resolves. */
export interface InKindAccounts {
  resolve(orgId: string, parts: DonatedPart[]): Promise<({ lineId: number } & ({ accountId: string } | { reason: string }))[]>;
}

/** One accepted gift of goods' thank-you letter, as the host fills its template. It carries no value. */
export interface DonorLetter {
  source: "receipt" | "manual";
  giftId: number;
  /** The donor's address, as the gift holds it when the letter is handed over. */
  to: string;
  donorFirstName: string;
  donorLastName: string;
  donorCompanyName: string | null;
  /** What was given, one gift line after another. */
  goods: { quantity: number; description: string }[];
  /** The receipt's date, or the date given for a gift without one, as stored (`YYYY-MM-DD`). */
  dateGiven: string | null;
}

/** How a handed-over letter's email stands in the host's outbox. */
export type DonorLetterOutboxState = "sending" | "sent" | "stuck" | "dismissed";

/** The host's mail out, for donor letters. */
export interface DonorLetterMail {
  /**
   * Hands one letter to the host's email outbox under `idempotencyKey`; a second hand-over under the
   * same key writes nothing. Answers "held" while the org's EIN is unset, having written nothing.
   * Rejects when it could not be handed over.
   */
  post(letter: DonorLetter, idempotencyKey: string): Promise<"handed_over" | "held">;
  /** Whether letters are held until the org's EIN is set. */
  held(): Promise<boolean>;
  /** The outbox state under each key; a key with no outbox row is left out. */
  states(keys: string[]): Promise<Map<string, DonorLetterOutboxState>>;
}

export interface BulkDonationConfig {
  auth: BulkDonationAuth;
  /** Called once per request: the host may resolve it from its own store, so never at boot. */
  org: () => Promise<OrgIdentity>;
  onFailure?: OnFailure;
  owners?: OwnerDirectory;
  catalog?: CatalogLookup;
  inventory?: InventoryApply;
  inKindQb?: InKindQbPosting;
  deposits?: IncomeDeposits;
  inKind?: InKindDirectory;
  capital?: InKindCapital;
  /** QuickBooks' live account list, read when an account rule saves an account. */
  quickBooksAccounts?: QboAccountList;
  /** Each gift line's account from the expense account rules. */
  partAccounts?: InKindAccounts;
  /** Unbound, no donor letter is handed over; owed letters wait for the binding. */
  donorLetters?: DonorLetterMail;
  /** The YYYY-MM-DD day `at` falls on in the org's time zone. Unbound, the UTC day. */
  orgDay?: (at: Date) => Promise<string>;
}

/** The slice of a route context a factory consumes: request + path params. */
export interface DonationRouteCtx {
  req: Request;
  params: Record<string, string>;
}

/** A route factory's body: parse → service → model bag (stripped by the host). */
export type DonationBag = Record<string, unknown>;
export type DonationRouteHandler = (ctx: DonationRouteCtx) => Promise<DonationBag>;

/** A stored file a file-route factory serves; the host emits `row.fileBlob`. */
export interface DonationFile {
  row: Record<string, unknown>;
  contentType: "text/plain";
  filename?: string;
}
export type DonationFileRouteHandler = (ctx: DonationRouteCtx) => Promise<DonationFile>;
