/**
 * The injection seam. The host (checkin) implements these and calls configureReceipt()
 * once; the library never imports the host or a sibling library. Every crossing is one
 * port; flipping a crossing swaps one binding. Unbound ports fall back to the inert
 * adapters in runtime.ts.
 */
import { z } from "zod";
import { KindedError, type FailureKind, type OrgIdentity } from "@checkin/component-kit";
import { asCurrencyCode } from "@checkin/money";
import { CURRENCY_CODE, MAX_LINE_QUANTITY, type CompletedReceipt, type InKindDonor } from "@checkin/receipt-types";
import type { ReceiptLimits } from "./lib/limits";
import { DollarsSchema, LINE_COST_RANGE, lineCostFits } from "./lib/schemas";
import { MAX_LINE_DESCRIPTION, MAX_LINE_LABEL, MAX_RETAILER } from "./lib/textLimits";

/** The acting host user, projected from the checkin Person. `id` is the Person.id. */
export interface ReceiptPrincipal {
  id: number;
  name: string | null;
  firstName: string;
  lastName: string;
  isAdult: boolean;
  /** The person's sign-in-verified email, which "I am the donor" records; null when they have none. */
  email?: string | null;
  /** Mailed receipts get the raised daily limit (a program lead or Board member); set by the sender lookup. */
  raisedMailLimit?: boolean;
  /** A Board member, who confirms a reimbursement on behalf of a reimbursee with no account. */
  isBoardMember?: boolean;
  /** Holds finance, operations or the board, and so may add a non-member as reimbursee. */
  addsPeople?: boolean;
  /** May not submit receipts, so the uploader's screens are closed to them and they confirm their own uploads as the person reimbursed. */
  cannotSubmit?: boolean;
}

export interface ReceiptAuth {
  /** The current host user, or null when unauthenticated (including a session with no integer id). */
  getPrincipal(): Promise<ReceiptPrincipal | null>;
}

export type { OrgIdentity };

// ── X6 / S1: receipt → workflow-mapping ──────────────────────────────────────

export const ingestResultSchema = z.object({
  id: z.number().int(),
  state: z.string(),
  created: z.boolean(),
});
export type IngestResult = z.infer<typeof ingestResultSchema>;

/** S1 push. The callee dedupes on `receiptId`; a replay answers `created: false`. A throw means not delivered. */
export interface ReceiptSink {
  ingestReceipt(receipt: CompletedReceipt): Promise<IngestResult>;
}

// ── X13: in-kind donor → donations ───────────────────────────────────────────

export { InKindDonorSchema, type InKindDonor } from "@checkin/receipt-types";

/**
 * X13. Both calls are idempotent on `receiptId`; a later recordInKindDonor replaces the donor.
 * `seq` is the receipt's donorSyncSeq: the callee ignores a call older than one it has seen.
 */
export interface DonorSink {
  recordInKindDonor(orgId: string, receiptId: string, donor: InKindDonor, seq: number): Promise<void>;
  withdrawInKind(orgId: string, receiptId: string, seq: number): Promise<void>;
}

// ── X12: reimbursement status ← expense ──────────────────────────────────────

export const reimbursementStatusSchema = z.map(z.string(), z.object({ paidOn: z.string().nullable(), statusUnavailable: z.boolean().optional() }));
export type PaidStatus = { paidOn: string | null; statusUnavailable?: boolean };

/** An owed receipt; a backfilled one names the hand-booked QuickBooks transaction it matched. */
export type ReimbursementAsk = { receiptId: string; qbEntity: string | null; qbTxnId: string | null };

/** X12. QuickBooks is the system of record; a receipt missing from the answer is not yet paid. */
export interface ReimbursementStatus {
  forReceipts(receipts: ReimbursementAsk[]): Promise<Map<string, PaidStatus>>;
}

// ── Purchase outcome ← receiving, expense, donations ───────────────────────

/** Where a finalized receipt's purchase stands downstream, as its uploader and reimbursee may read it. */
export const purchaseOutcomeSchema = z.object({
  receiving: z.enum(["waiting", "applying", "stuck", "received"]).nullable(),
  /** The receipt's lines still open on receiving's receive queue; absent means none. */
  openBackorders: z.number().int().nonnegative().optional(),
  money: z
    .object({
      status: z.enum(["awaiting_confirmation", "awaiting_approval", "exception", "with_finance", "line_rejected", "complete", "not_posted", "backfill"]),
      /** The approver's reason on each rejected line; empty otherwise. */
      notes: z.array(z.string()),
    })
    .nullable(),
  gift: z.enum(["awaiting_decision", "accepted", "refused", "returned"]).nullable(),
});
export type PurchaseOutcome = z.infer<typeof purchaseOutcomeSchema>;
export const purchaseOutcomesSchema = z.map(z.string(), purchaseOutcomeSchema);

/** The host's answer for finalized receipts; a receipt missing from it has not reached any downstream library. */
export interface PurchaseOutcomes {
  forReceipts(receiptIds: string[]): Promise<Map<string, PurchaseOutcome>>;
}

// ── Submitter confirmations ← expense ──────────────────────────────────────

/** A reimbursement whose expense waits for the person reimbursed to confirm its receipt. */
export interface AwaitedConfirmation {
  receiptId: string;
  reimburseePersonId: number;
  /** The fields of the finance change that cleared the last confirmation; empty when none was given. */
  changedFields: string[];
}

/**
 * The submitter's signature on a reimbursement whose expense exists, given by the person
 * reimbursed. Finance changing what was claimed or is paid clears it there, and it is given again.
 */
export interface SubmitterConfirmations {
  /** The org's reimbursements whose expense waits for the confirmation. */
  awaiting(): Promise<AwaitedConfirmation[]>;
  /** The same, only for reimbursees the expense stores under one of the given ids. */
  awaitingFor(reimburseePersonIds: number[]): Promise<AwaitedConfirmation[]>;
  /**
   * Records the confirmation on every line of the receipt's expense still waiting for it, signed by
   * `signer`: the reimbursee, or a Board member on their behalf giving `reason`. False when none waits.
   */
  confirm(receiptId: string, reimburseePersonId: number, signer: { id: number; name: string | null }, reason: string | null): Promise<boolean>;
  /** The given receipts whose expense waits for a confirmation `signerUserId` may sign, by the same rules `confirm` refuses with. */
  confirmable(receiptIds: string[], signerUserId: number): Promise<string[]>;
}

/** The host's households, for the rule that nobody decides a receipt their household is party to. */
export interface ReceiptHouseholds {
  /** Everyone in the given people's households. */
  householdOf(personIds: number[]): Promise<number[]>;
}

/**
 * The host's record of merges. A receipt keeps the person ids it was written with, and a merge
 * cannot reach this database, so every read asks here who an id names now.
 */
export interface ReceiptPersonIds {
  /** The live person each id names today, following merges; null for an id that names nobody live. */
  liveIds(personIds: number[]): Promise<Map<number, number | null>>;
  /** Every id a row may still hold for this live person: their own and each one merged into them. */
  storedIdsOf(personId: number): Promise<number[]>;
}

// ── OCR provider ─────────────────────────────────────────────────────────────

// OCR output is untrusted, so it carries the manual-entry bounds.
export const OcrLineItemSchema = z.object({
  description: z.string().min(1).max(MAX_LINE_DESCRIPTION),
  partNumber: z.string().max(MAX_LINE_LABEL).optional(),
  manufacturer: z.string().max(MAX_LINE_LABEL).optional(),
  quantity: z.number().finite().positive().max(MAX_LINE_QUANTITY),
  unitPrice: DollarsSchema,
  totalPrice: DollarsSchema.optional(),
  isDelayed: z.boolean(),
}).refine(lineCostFits, LINE_COST_RANGE);

/** What OCR may fill: the receipt's own details. Never reimbursee, vendor or needsReimbursement. */
export const OcrDataSchema = z.object({
  retailer: z.string().max(MAX_RETAILER),
  receiptNumber: z.string().max(200).optional(),
  orderNumber: z.string().max(200).optional(),
  receiptDate: z.string().max(50),
  currency: z.string().regex(CURRENCY_CODE).transform(asCurrencyCode),
  shipping: DollarsSchema,
  tax: DollarsSchema,
  // A stored reading without a tip has none.
  tip: DollarsSchema.default(0),
  // A stored reading without a fee has none.
  fee: DollarsSchema.default(0),
  discount: DollarsSchema,
  // Null when the reading found no total; the submitter fills it in.
  receiptTotal: DollarsSchema.nullable(),
  receiptTotalText: z.string().max(100).optional(),
  lineItems: z.array(OcrLineItemSchema).max(200),
});
export type OcrLineItem = z.infer<typeof OcrLineItemSchema>;
export type OcrData = z.infer<typeof OcrDataSchema>;

/** A failure carries its kind and a short reason in plain words, never the service's own text. */
export type OcrResult = { success: true; data: OcrData } | { success: false; kind: FailureKind; error: string };

/** The reason of a `data` failure the reading service refused outright, so a run of them across receipts can be told apart. */
export const OCR_FILE_REFUSED = "the reading service refused the file";

/** Reads a stored receipt file. Never throws: every failure is `{ success: false }`. */
export interface OcrProvider {
  /** `rotation` is the clockwise turn, in degrees, that shows the receipt's image upright. */
  extract(file: Buffer, mimeType: string, rotation?: number): Promise<OcrResult>;
}

// ── Mail intake (phase G) ────────────────────────────────────────────────────

/** The host's people, for attributing a mailed receipt to its sender. */
export interface ReceiptPeople {
  /** The one live person allowed to submit receipts whom the host identifies by exactly this address, else null. */
  submitterByEmail(address: string): Promise<ReceiptPrincipal | null>;
  /**
   * Approves `address` as this person's mail alias and runs `assign` inside the same host
   * transaction: a refused or failed alias write runs no assign, and an assign that throws undoes
   * the alias. Unbound, finance cannot remember an address while assigning.
   */
  rememberMailAlias?<T>(input: { actorId: number; personId: number; address: string; mailItemId: number }, assign: () => Promise<T>): Promise<T>;
  /** The person who added exactly this address as theirs and waits for finance to approve it, else null. */
  mailClaimant?(address: string): Promise<{ personId: number; email: string } | null>;
  /**
   * Drops the waiting claim on `address` and runs `discard` inside the same host transaction: a
   * refused drop runs no discard, and a discard that throws keeps the claim. Unbound, finance
   * cannot say held mail is not its claimant's.
   */
  dropMailClaim?<T>(input: { actorId: number; address: string; mailItemId: number }, discard: () => Promise<T>): Promise<T>;
  /**
   * Everyone any of these addresses may belong to: by sign-in email, verified or not, or by an added
   * address, approved or waiting. For refusing only, never for crediting mail. Unbound, nobody.
   */
  personIdsAt?(addresses: string[]): Promise<number[]>;
}

/** The host's names for its people, for finance reading who uploaded a receipt. */
export interface ReceiptPersonNames {
  /** Each person's name by id; an id it can't name is missing. */
  namesOf(personIds: number[]): Promise<Map<number, string>>;
}

/** A person the uploader may name as reimbursee. `id` is the Person.id. */
export interface ReimburseeOption {
  id: number;
  name: string;
}

/** The host's people an uploader may name as reimbursee. Only an adult is reimbursed. */
export interface ReceiptReimbursees {
  /** Live adults whose name contains `query`, at most `limit` of them. */
  search(query: string, limit: number): Promise<ReimburseeOption[]>;
  /** The live person with this id and whether they are a known adult, else null. */
  byId(personId: number): Promise<(ReimburseeOption & { isAdult: boolean }) | null>;
  /** Those of these people with no account to sign in with, who so cannot confirm for themselves. */
  withoutAccount(personIds: number[]): Promise<number[]>;
  /**
   * Live people whose whole name is `name`, ignoring case and extra spaces. `isAdult` is false
   * when no age is on file; a known child is left out.
   */
  named(name: string): Promise<(ReimburseeOption & { isAdult: boolean })[]>;
  /** Adds a non-member adult known only by name, in a household of their own, audited as added by `actorId`. */
  addNonMemberAdult(name: string, actorId: number): Promise<ReimburseeOption>;
}

/** One MIME part as the Gmail API's `format=full` returns it; `body.data` is base64url. */
export interface MailPart {
  mimeType: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: MailPart[];
}

/** A message in the Gmail API's `format=full` shape; `internalDate` is epoch ms as a string. */
export interface MailMessage {
  id: string;
  internalDate: string;
  payload: MailPart;
}

/** Gmail's 404 for one message: the mailbox no longer has it, so it was deleted and can't be lost. */
export class MailMessageGone extends KindedError {
  constructor() {
    super("settings", "Gmail request failed: 404");
  }
}

/** Read-only access to the receipt mailbox. */
export interface MailboxReader {
  /** The mailbox's own address, from configuration. */
  address: string;
  /** Ids of messages received in the last `days` days, oldest first. Mail the mailbox sent is not listed. */
  listRecent(days: number): Promise<string[]>;
  /** The whole message as the mailbox holds it (Gmail's `format=raw`), and when it arrived (epoch ms, as a string). Rejects with MailMessageGone when the mailbox no longer has it. */
  getRaw(id: string): Promise<{ raw: Buffer; internalDate: string }>;
  /**
   * One page of the mailbox's change history after `startId`, records oldest first, or `expired`
   * when Gmail no longer keeps history from `startId`. Pass the previous page's `nextPageToken`
   * with the same `startId` to read the next page.
   */
  history(startId: string, pageToken?: string): Promise<MailHistoryPage | MailHistoryExpired>;
  /** The mailbox's current history ID. */
  currentHistoryId(): Promise<string>;
}

/** One record of a mailbox's change history. */
export interface MailHistoryRecord {
  /** The record's own history ID: a decimal string of an unsigned 64-bit number. */
  id: string;
  /**
   * Messages this record brought into the mailbox: added, or taken out of Spam or Trash. Mail the
   * mailbox sent, drafts, and mail still in Spam or Trash are left out. Often empty.
   */
  arrivals: string[];
}

export interface MailHistoryPage {
  status: "page";
  records: MailHistoryRecord[];
  /** The mailbox's current history ID when Gmail answered. */
  mailboxHistoryId: string;
  /** Absent on the last page. */
  nextPageToken?: string;
}

/** Gmail no longer keeps history from the start ID asked for. */
export interface MailHistoryExpired {
  status: "expired";
}

/** Mail intake paused storing mail because too many held or deferred items are stored; the mail waits in the mailbox. */
export interface MailHoldCeilingEvent {
  orgId: string;
  /** Held and deferred items stored when the run paused. */
  unresolved: number;
  /** Files this run left in the mailbox for a later run. */
  waiting: number;
}

/** A sender reached their cap of mailed receipts waiting, and their new file was refused; raised once per episode. */
export interface MailSenderCapEvent {
  orgId: string;
  /** The sender's verified address. */
  senderAddress: string;
  /** Their receipts and deferred files waiting when the file was refused. */
  waiting: number;
  cap: number;
}

/** Mail the run did not fully read that leaves the window within 10 days. */
export interface MailAgingOutEvent {
  orgId: string;
  /** Messages at risk: partly read or failed ones, and every message a run did not reach. One that cannot be fetched counts, since its age is unknown. */
  messages: number;
  /** When the oldest dated at-risk message arrived; null when none could be dated. */
  oldestReceivedAt: Date | null;
}

/** One acknowledgement of a mailed receipt, to one recipient. */
/**
 * Why a mailed file was not accepted. `no_receipt` stands for a whole message that held nothing to
 * read, `no_amount` for a message whose only candidate was its text, which named no amount.
 * `sender_cap`: the sender already had their cap of receipts waiting. `lost`: a deferred file whose
 * stored copy was gone when it was retried. `ceiling` is only read from stored refusals; intake never writes it.
 */
export type MailRefusalReason = "too_large" | "wrong_type" | "empty" | "forwarded" | "ceiling" | "sender_cap" | "no_receipt" | "no_amount" | "lost";

export interface MailRefusal {
  file: string;
  reason: MailRefusalReason;
  /** On `sender_cap`, the sender's receipts waiting when it was refused. */
  waiting?: number;
}

export interface MailAcknowledgement {
  to: string;
  /** True when the recipient is the person the receipt is credited to. */
  mine: boolean;
  /** The credited person's name; null on a sender's copy when the receipt went to someone else. */
  creditedName: string | null;
  senderAddress: string;
  /** The receipts this copy names, in ledger order; empty on a notice that only reports refused files. */
  receiptIds: string[];
  receivedAt: Date;
  /** The message's refused files; only ever on the sender's copy. */
  refused: MailRefusal[];
  /** True when the message's stored copy expired with files never read; only ever on the sender's copy. */
  unprocessed: boolean;
  /** Unique to this notice; its Message-ID is built from it by `noticeMessageId`. */
  noticeId: string;
}

const NOTICE_ID_PREFIX = "<receipt-notice.";

/** The Message-ID a notice goes out with, on the receipt mailbox's domain, so intake can tell a reply to it. */
export function noticeMessageId(noticeId: string, mailboxAddress: string): string {
  return `${NOTICE_ID_PREFIX}${noticeId}@${mailboxAddress.slice(mailboxAddress.lastIndexOf("@") + 1).toLowerCase()}>`;
}

/** True when `messageId` is one `noticeMessageId` made for this mailbox. */
export function isNoticeMessageId(messageId: string, mailboxAddress: string): boolean {
  const id = messageId.trim().toLowerCase();
  return id.startsWith(NOTICE_ID_PREFIX) && id.endsWith(noticeMessageId("", mailboxAddress).slice(NOTICE_ID_PREFIX.length));
}

/** The host's mail out, for acknowledging mailed receipts. */
export interface ReceiptReplies {
  /** The live, sign-in-verified person's email and name, else null. */
  contactOf(personId: number): Promise<{ email: string; name: string } | null>;
  /**
   * Hands one acknowledgement to the host's email outbox, which sends it and lists a failed send as
   * stuck. A second hand-over under the same `idempotencyKey` writes nothing. Rejects when it could
   * not be handed over.
   */
  post(ack: MailAcknowledgement, idempotencyKey: string): Promise<void>;
}

/**
 * A receipt outcome its uploader, and the person reimbursed when different, are each emailed once; or
 * a confirmation the person reimbursed is asked for, or reminded of, which goes to them alone.
 */
export interface OutcomeNotice {
  receiptId: string;
  outcome: "receipt_rejected" | "confirmation_requested" | "confirmation_reminder";
  /** The person reimbursed uploaded it too, so they confirm on the receipt's own page, not the confirm page. */
  confirmsOnReceipt?: boolean;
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

/** Finance alerts the host binds. */
export interface ReceiptAlerts {
  mailHoldCeilingReached(event: MailHoldCeilingEvent): Promise<void>;
  mailSenderCapReached(event: MailSenderCapEvent): Promise<void>;
  mailAgingOut(event: MailAgingOutEvent): Promise<void>;
}

/** Where receipt and held-mail files live. The host binds it; the library takes no storage dependency. */
export interface ReceiptFileStore {
  /** Writes once; refuses a key already written and a body not matching `sha256` (hex). */
  put(key: string, bytes: Uint8Array, sha256: string): Promise<void>;
  /** The object's bytes, or null when it does not exist. */
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

/** How the host writes a date for people: in the org's time zone. */
export interface ReceiptOrgDates {
  /** The day `at` falls on in the org's time zone, as the host writes a date. */
  day(at: Date): Promise<string>;
  /** Today in the org's time zone, as YYYY-MM-DD. */
  today(): Promise<string>;
  /** The org's IANA time zone, for a date the library words itself. */
  timeZone(): Promise<string>;
}

/** A stuck item a person took off the host's Problems list, keyed by its step, id and the failure time it was listed with. */
export interface ReceiptProblemDismissals {
  /** The items not dismissed at their current `failedAt`, in order. */
  withoutDismissed<T extends { id: string; failedAt: Date }>(step: string, items: T[]): Promise<T[]>;
}

export interface ReceiptConfig {
  auth: ReceiptAuth;
  /** Async accessor, resolved per call: the host may read the org from its own store. */
  org: () => Promise<OrgIdentity>;
  receiptSink?: ReceiptSink;
  donorSink?: DonorSink;
  reimbursementStatus?: ReimbursementStatus;
  submitterConfirmations?: SubmitterConfirmations;
  purchaseOutcomes?: PurchaseOutcomes;
  households?: ReceiptHouseholds;
  personIds?: ReceiptPersonIds;
  ocr?: OcrProvider;
  people?: ReceiptPeople;
  personNames?: ReceiptPersonNames;
  reimbursees?: ReceiptReimbursees;
  alerts?: ReceiptAlerts;
  problemDismissals?: ReceiptProblemDismissals;
  /** Unset means dates people read are written in UTC. */
  orgDates?: ReceiptOrgDates;
  /** Unset means mail intake is unbound and the step does nothing. */
  mailbox?: MailboxReader;
  /** Days the store keeps a captured message's raw copy (its `mail-raw/` lifecycle rule), set per environment. */
  rawMailRetentionDays: number;
  /** The month (1–12) whose last day ends the fiscal year, which dates each record's Form 990 deadline. */
  fiscalYearEndMonth: number;
  /** Unset means acknowledgements wait unsent. */
  replies?: ReceiptReplies;
  /** Unset means outcome emails wait unsent. */
  outcomeMail?: OutcomeMail;
  /** Overrides for the daily intake limits; unset ones keep DEFAULT_LIMITS. */
  limits?: Partial<ReceiptLimits>;
  /** Unset means every file read and write throws. */
  fileStore?: ReceiptFileStore;
}

// ── Route factories (mounted by the host under its handler()) ──────────────────

/** The slice of a route context a factory consumes. */
export interface ReceiptRouteCtx {
  req: Request;
  params: Record<string, string>;
  /** Which rows the view handler() picked may act on. */
  access: "finance" | "submitter";
  /** The caller's Person.id under FINANCE's own view; null under any other view, BOARD's included. */
  financeActorId: number | null;
  /** The caller's Person.id under the submitter view; null under the finance view or with no session person. */
  submitterActorId: number | null;
}

/** A route factory's body: parse → service → model bag (stripped by the host). */
export type ReceiptBag = Record<string, unknown>;
export type ReceiptRouteHandler = (ctx: ReceiptRouteCtx) => Promise<ReceiptBag>;

/** A stored file a file-route factory serves; the host refuses a type it cannot deliver and emits `row.fileBlob`. */
export interface ReceiptFile {
  row: Record<string, unknown>;
  contentType: string;
  filename?: string;
}
export type ReceiptFileRouteHandler = (ctx: ReceiptRouteCtx) => Promise<ReceiptFile>;
