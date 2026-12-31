import { isServiceError, ServiceError } from "@checkin/component-kit";
import { SAME_NAME_CODE, sameNameMessage } from "@checkin/component-kit/sameName";
import { centsToDollars } from "@checkin/money";
import { DEFAULT_CURRENCY, DONOR_NAME_MAX, DonorEmailSchema, InKindDonorFieldsSchema, NO_DONOR_EMAIL_LABEL, type ReceiptState } from "@checkin/receipt-types";
import { z } from "zod";
import { db, type ReceiptUpdate, type Tx } from "../db";
import type { Prisma } from "../generated/prisma/client";
import {
  OcrDataSchema,
  purchaseOutcomesSchema,
  reimbursementStatusSchema,
  type OcrData,
  type OcrResult,
  type PaidStatus,
  type PurchaseOutcome,
  type ReceiptPrincipal,
  type ReimbursementAsk,
  type ReimburseeOption,
} from "../contract";
import type { ReceiptAuditAction } from "../lib/auditActions";
import { sendDonorSync } from "../lib/donor-sync";
import { EXPENSE_REJECTED, REJECTED_AS_COPY } from "../lib/describeReceipt";
import { describeKept, describeReceipts, duplicateGroup as computeGroup, liveGroup, type DuplicateGroup, type DuplicateMember } from "../lib/duplicateGroup";
import { checkReceiptFile } from "../lib/file-type";
import { insertReceipt, toLineRows, type NewLine } from "../lib/insert";
import { liveIds } from "../lib/livePeople";
import { lineTotalAfterEdit } from "../lib/lineMath";
import { messageFiles } from "../lib/mailLedger";
import { deleteStoredFiles, readStoredFile, RETENTION_FILE_DELETED } from "../lib/fileStorage";
import { listFilterWhere, type ReceiptListFilter } from "../lib/listFilter";
import { MAX_REASON } from "../lib/reasonLimits";
import { oweOutcomeNotice, sendOutcomeNotices } from "./outcomeNotices";
import { BODY_COPY_DISCARDED, checkDuplicate, financialReviewReasons, getOrgSettings, pushReceipt, runFullFlow, SUBMITTER_CORRECTION_FIELDS } from "../lib/receipt-flow";
import { listWords, missingDetails } from "../lib/missingDetails";
import { showsFigures } from "../lib/shownFigures";
import { READING_APPLIED } from "../lib/submitterCorrections";
import { inUsDollars, isForeign } from "../lib/usDollars";
import {
  AddLineItemSchema,
  ApproveInputSchema,
  EditLineItemSchema,
  EditReceiptSchema,
  InKindInputSchema,
  LINE_COST_MESSAGE,
  MAX_CENTS,
  RotationInputSchema,
  toCents,
  UploadInputSchema,
  type DonorInput,
} from "../lib/schemas";
import { audit, ReceiptMoveRefusedError, ReceiptStateConflictError, receiptRepo, stuckSince, stuckUndelivered, type Actor, type AuditEntry, type ReceiptMove, type ReceiptRow } from "../repositories/receipt";
import { getOrgId, limits, ports, requireActor } from "../runtime";
import { OCR_OFF_NOTE, OCR_PAUSED_NOTE } from "../lib/ocrOff";
import { DAILY_LIMIT_REACHED, OCR_DELAYED } from "../lib/ocrAllowance";
import { DAY_MS } from "../lib/limits";
import { byDeadline } from "../lib/deadline";
import { receiptMachine, type ReceiptEvent } from "../workflows/receipt.machine";
import { runPipeline } from "../workflows/receipt.routing";
import { apply } from "@checkin/lifecycle";
import { FINANCE_ACTION_STATES, SUBMITTER_ACTION_STATES } from "../nav";

/**
 * Who the route admitted. `submitter` acts on only the receipts the caller uploaded, and also
 * reads and turns those naming them as reimbursee; `finance` acts org-wide. Authorization itself is the host route's; this narrows the rows.
 */
export type Access = "submitter" | "finance";

/** Receipts waiting on one FINANCE viewer: all of them, and per FINANCE_ACTION_STATES state. */
export type FinanceCounts = { total: number; byState: Record<string, number> };

const EDITABLE: ReadonlySet<string> = new Set(["ocr_queued", "ocr_failed", "validation_failed", "submitter_review"]);
const IN_SUBMITTER_REVIEW: ReadonlySet<string> = new Set(["submitter_review"]);
const NEEDS_ATTENTION: ReceiptState[] = ["duplicate_flagged", "validation_failed", "submitter_review", "ocr_failed", "flow_error"];

/** When each undelivered receipt of `ids` that is stuck became stuck, as the review list shows it; no error text. */
async function firstFailures(ids: string[]): Promise<Map<string, { lastPushFailedAt: Date }>> {
  if (ids.length === 0) return new Map();
  const since = await stuckSince({ id: { in: ids }, ...stuckUndelivered() });
  return new Map([...since].map(([id, at]) => [id, { lastPushFailedAt: at }]));
}

/** A stuck receipt's stuck-since time and latest error, for finance on the receipt's own page. */
async function failureOf(id: string): Promise<{ lastPushFailedAt: Date; lastError: string | null } | undefined> {
  const [since, row] = await Promise.all([
    stuckSince({ id, OR: [{ firstFailedAt: { not: null } }, stuckUndelivered()] }),
    db.receipt.findUnique({ where: { id }, select: { lastError: true } }),
  ]);
  const at = since.get(id);
  return at && row ? { lastPushFailedAt: at, lastError: row.lastError } : undefined;
}

/** The receipt as a submitter sees it: donor names are pii, read by finance only. */

export type SubmitterReceipt = Omit<ReceiptRow, "donorFirstName" | "donorLastName" | "donorCompanyName"> & { rejectionUnacknowledged: boolean };

/** A rejected receipt its uploader has not yet acknowledged; it counts in their pill until they do. */
const rejectionUnacknowledged = (row: Pick<ReceiptRow, "state" | "rejectionAcknowledgedAt">): boolean =>
  row.state === "rejected" && row.rejectionAcknowledgedAt === null;

function toSubmitterView(row: ReceiptRow): SubmitterReceipt {
  const { donorFirstName: _f, donorLastName: _l, donorCompanyName: _c, ...rest } = row;
  return { ...rest, rejectionUnacknowledged: rejectionUnacknowledged(row) };
}

/** X12 answer; null when QuickBooks is off or the read fails, never an error on the page. */
async function paidStatus(owed: ReimbursementAsk[]): Promise<Map<string, PaidStatus> | null> {
  try {
    return reimbursementStatusSchema.parse(await ports().reimbursementStatus.forReceipts(owed));
  } catch (err) {
    console.warn("[receipt] reimbursement status unavailable", err);
    return null;
  }
}

/** Downstream outcome of each finalized receipt; null when it cannot be read, never an error on the page. */
async function purchaseOutcomes(rows: { id: string; state: string }[]): Promise<Map<string, PurchaseOutcome> | null> {
  const ids = rows.filter((r) => r.state === "receipt_finalized").map((r) => r.id);
  if (!ids.length) return new Map();
  try {
    return purchaseOutcomesSchema.parse(await ports().purchaseOutcomes.forReceipts(ids));
  } catch (err) {
    console.warn("[receipt] purchase outcome unavailable", err);
    return null;
  }
}

/** A finalized receipt's outcome as a view field: `{ unavailable: true }` when the read failed. */
function outcomeOf(r: { id: string; state: string }, outcomes: Map<string, PurchaseOutcome> | null): PurchaseOutcome | { unavailable: true } | null {
  if (r.state !== "receipt_finalized") return null;
  if (!outcomes) return { unavailable: true };
  return outcomes.get(r.id) ?? { receiving: null, money: null, gift: null };
}

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ServiceError(400, result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  return result.data;
}

function transitionError(err: unknown): never {
  if (err instanceof ReceiptMoveRefusedError) throw new ServiceError(400, err.message);
  if (err instanceof ReceiptStateConflictError) throw new ServiceError(409, err.message);
  throw err;
}

async function load(id: string, access: Access, actor: ReceiptPrincipal): Promise<ReceiptRow> {
  const row = await receiptRepo.find(id, await getOrgId());
  if (!row || (access === "submitter" && row.uploadedByUserId !== actor.id)) throw new ServiceError(404, "Receipt not found");
  return row;
}

/** Load a receipt to read or turn: a submitter's uploaded receipts and those naming them as reimbursee. */
async function loadToView(id: string, access: Access, actor: ReceiptPrincipal): Promise<ReceiptRow> {
  const row = await receiptRepo.find(id, await getOrgId());
  const theirs = row && (row.uploadedByUserId === actor.id || row.reimburseePersonId === actor.id);
  if (!row || (access === "submitter" && !theirs)) throw new ServiceError(404, "Receipt not found");
  return row;
}

/**
 * Load a receipt to change it. Once workflow-mapping has received it, it is fixed here: the
 * callee keeps the first delivery, so a changed re-push would be silently dropped.
 */
async function loadForChange(id: string, access: Access, actor: ReceiptPrincipal): Promise<ReceiptRow> {
  const row = await load(id, access, actor);
  if (row.pushedAt) throw new ServiceError(409, "This receipt was already sent to part mapping and can no longer be changed");
  return row;
}

const EDIT_STATE_MESSAGE = "Receipt can only be edited in ocr_queued, ocr_failed, validation_failed or submitter_review state";

/** Locks the receipt against edits and moves until `tx` ends, and returns it as of the lock. */
async function lockReceipt(tx: Tx, { id, orgId }: Pick<ReceiptRow, "id" | "orgId">): Promise<ReceiptRow | undefined> {
  await tx.$queryRaw`SELECT id FROM receipt_details WHERE id = ${id} FOR UPDATE`;
  return receiptRepo.find(id, orgId, tx);
}

/**
 * Re-check the state under a row lock inside an edit's transaction, so the edit commits before any
 * step that freezes the receipt, or not at all. Delivery happens only from a frozen state.
 * Returns the row as of the lock: audit before-values and gates must come from it, since a row read
 * earlier can predate an edit this one queued behind.
 */
async function lockForEdit(
  tx: Tx,
  row: Pick<ReceiptRow, "id" | "orgId">,
  states: ReadonlySet<string>,
  message: string,
): Promise<ReceiptRow> {
  const locked = await lockReceipt(tx, row);
  if (!locked || !states.has(locked.state)) throw new ServiceError(400, message);
  return locked;
}

/** Move along one machine edge with a compare-and-set on the state the receipt was read in, audited in the same transaction. */
async function step(
  row: ReceiptRow,
  event: ReceiptEvent,
  set: Omit<ReceiptMove, "audit">,
  actor: Actor | null,
  action: ReceiptAuditAction,
  valueAfter: string | null = null,
  tx?: Tx,
): Promise<void> {
  try {
    await receiptRepo.move(row, event, { ...set, audit: { action, valueAfter } }, actor, tx);
  } catch (e) {
    transitionError(e);
  }
}

/** Refuses with a 400 a move the machine has no edge for from the receipt's state. */
function assertMove(row: Pick<ReceiptRow, "state">, event: ReceiptEvent): void {
  if (!receiptMachine.events[event].from.includes(row.state)) transitionError(new ReceiptMoveRefusedError(row.state, event));
}

/** An audited 403: the attempt is on the receipt's record even though nothing changed. */
async function refuse(row: ReceiptRow, actor: ReceiptPrincipal, attempted: string, message: string): Promise<never> {
  await audit(db, row.id, actor, { action: "decision_refused", valueAfter: attempted });
  throw new ServiceError(403, message);
}

type Parties = Pick<ReceiptRow, "uploadedByUserId" | "reimburseePersonId">;

/**
 * The uploader, the reimbursee, and everyone in either one's household; null when a party names
 * nobody live, since their household cannot then be known and nobody can be cleared.
 */
async function conflictedParties(row: Parties): Promise<number[] | null> {
  const parties = partiesOf(row);
  const live = await liveIds(parties);
  const people = parties.flatMap((id) => live.get(id) ?? []);
  if (people.length !== parties.length) return null;
  return [...people, ...(await ports().households.householdOf(people))];
}

function partiesOf(row: Parties): number[] {
  return [row.uploadedByUserId, row.reimburseePersonId].filter((id): id is number => id != null);
}

/**
 * Whether `personId` is party to each row: its uploader or reimbursee, or in either one's household.
 * A party naming nobody live refuses the row. Two host reads, however many rows; none for no rows.
 */
async function conflictsOf(rows: Parties[], personId: number): Promise<(row: Parties) => boolean> {
  if (rows.length === 0) return () => true;
  const [live, household] = await Promise.all([liveIds(rows.flatMap(partiesOf)), ports().households.householdOf([personId])]);
  // One household per person, so `personId` shares a household with a party exactly when that party is in theirs.
  const conflicted = new Set([personId, ...household]);
  const clear = (id: number) => {
    const person = live.get(id);
    return person != null && !conflicted.has(person);
  };
  return (row) => !partiesOf(row).every(clear);
}

/** The receipt write that records finance's decision, replacing any earlier one. */
function recordFinanceReview(
  outcome: "approved" | "rejected",
  row: ReceiptRow,
  reasons: string[],
  actor: ReceiptPrincipal,
  note: string | null,
  decidedAt: Date,
): ReceiptUpdate {
  const review = { outcome, reasons, decidedByUserId: actor.id, note, taxCents: row.taxCents, decidedAt };
  return { financeReview: { upsert: { create: review, update: review } } };
}

/** Why `actor` may not decide on the receipt, or null when they may. */
async function selfDecisionRefusal(row: Parties, actor: ReceiptPrincipal): Promise<string | null> {
  const parties = await conflictedParties(row);
  if (parties === null) return "This receipt names someone who is no longer on file, so nobody can be cleared to decide it";
  return parties.includes(actor.id) ? "You cannot decide on a receipt that you or your household uploaded or is reimbursed for" : null;
}

async function refuseSelfDecision(row: ReceiptRow, actor: ReceiptPrincipal, attempted: string): Promise<void> {
  const refusal = await selfDecisionRefusal(row, actor);
  if (refusal) await refuse(row, actor, attempted, refusal);
}

/**
 * The access a write runs with. Finance on a receipt it is party to holds no finance rights:
 * the uploader acts as its submitter, and anyone else conflicted is refused.
 */
async function writeAccess(row: ReceiptRow, access: Access, actor: ReceiptPrincipal, attempted: string): Promise<Access> {
  if (access === "submitter" || row.uploadedByUserId === actor.id) return "submitter";
  await refuseSelfDecision(row, actor, attempted);
  return "finance";
}

/** The printed figures finance's dollar total stands for: receipt fields, and the lines as a whole. */
const PRINTED_FIGURES: ReadonlySet<string> = new Set(["currency", "shippingCents", "taxCents", "tipCents", "feeCents", "discountCents", "receiptTotalCents", "lineItems"]);
/** What a reimbursement's submitter claimed or is paid. `shownFigures` carries the same fields, with the dollar total. */
const CLAIM_FIELDS: ReadonlySet<string> = new Set([...PRINTED_FIGURES, "receiptDate"]);

/** After an edit to `fields`: clears the dollar total entered for the old figures, and voids the confirmation of them. */
async function afterEdit(tx: Tx, row: ReceiptRow, actor: ReceiptPrincipal, fields: string[]): Promise<void> {
  await clearDollarTotal(tx, row, actor, fields);
  await voidConfirmation(tx, row, actor, fields.filter((f) => CLAIM_FIELDS.has(f)));
}

/** Clears finance's dollar total, and the approval given with it, when a figure it was entered for changes. Audited. */
async function clearDollarTotal(tx: Tx, row: ReceiptRow, actor: ReceiptPrincipal, fields: string[]): Promise<void> {
  if (row.usdTotalCents === null || !fields.some((f) => PRINTED_FIGURES.has(f))) return;
  await tx.receiptDetail.update({ where: { id: row.id }, data: { usdTotalCents: null, approvedAt: null } });
  await tx.receiptFinanceReview.deleteMany({ where: { receiptId: row.id } });
  await audit(tx, row.id, actor, { action: "usd_total_cleared", fieldChanged: "usdTotalCents", valueBefore: String(row.usdTotalCents) });
}

/**
 * The dollar total finance approves a receipt with, in cents: what the card or bank charged on a
 * receipt in another currency, and null on one in US dollars. A receipt that totals 0 needs none typed.
 */
async function approvedDollarTotal(tx: Tx, row: ReceiptRow, usdTotal: number | undefined): Promise<number | null> {
  if (!isForeign(row)) {
    if (usdTotal !== undefined) throw new ServiceError(400, "This receipt is already in US dollars");
    return null;
  }
  const cents = toCents(usdTotal);
  if (row.receiptTotalCents === 0) {
    if (cents !== 0) throw new ServiceError(400, "This receipt totals 0, so its US dollar total is 0");
    return 0;
  }
  if (cents === 0) throw new ServiceError(400, "Enter the total in US dollars, from the card or bank statement");
  const { charges, lines } = inUsDollars(row, await receiptRepo.listLineItems(row.id, tx), cents);
  const amounts = [...Object.values(charges), ...lines.flatMap((l) => [l.unitPriceCents, l.totalPriceCents])];
  if (amounts.some((c) => c > MAX_CENTS)) throw new ServiceError(400, "That US dollar total is too large for this receipt");
  return cents;
}

/**
 * Clears the submitter's confirmation of a reimbursement when anyone but the person whose
 * confirmation it is changes what was claimed or is paid, so the pipeline sends it back to their
 * review. That person is the reimbursee, or the uploader while no reimbursee is known. Audited
 * naming the fields.
 */
async function voidConfirmation(
  tx: Tx,
  row: ReceiptRow,
  actor: ReceiptPrincipal,
  fields: string[],
): Promise<void> {
  if (actor.id === (row.reimburseePersonId ?? row.uploadedByUserId) || !row.needsReimbursement || !row.reviewedAt || fields.length === 0) return;
  await tx.receiptDetail.update({ where: { id: row.id }, data: { reviewedAt: null, reviewedByUserId: null, reviewedOnBehalfReason: null } });
  await audit(tx, row.id, actor, {
    action: "submitter_confirmation_voided",
    fieldChanged: fields.join(","),
    valueBefore: row.reviewedAt.toISOString(),
  });
}

/** The host's refusal hook for a typed-in donor (it throws to refuse). "I am the donor" never reaches it: the person deciding the gift is the independent check. */
export type DonorCheck = (donor: { lastName: string }) => Promise<void>;

async function checkTypedDonor(input: { isInKind: boolean; donor?: DonorInput }, checkDonor?: DonorCheck) {
  if (input.isInKind && input.donor && !("self" in input.donor)) await checkDonor?.(input.donor);
}

const DONOR_FIELDS = ["donorFirstName", "donorLastName", "donorCompanyName", "donorEmail", "donorNoEmail"] as const;

const auditValue = (v: string | boolean | null): string | null => (v === null ? null : String(v));

const NO_VERIFIED_EMAIL = `Your account has no verified email to send the gift receipt to. Type your email, or tick "${NO_DONOR_EMAIL_LABEL}".`;

/** The donor's email or the no-email box; "I am the donor" with neither takes the uploader's verified address. */
function donorEmail(donor: DonorInput, actor: ReceiptPrincipal): { donorEmail: string | null; donorNoEmail: boolean } {
  if (donor.noEmail) return { donorEmail: null, donorNoEmail: true };
  if (donor.email) return { donorEmail: donor.email, donorNoEmail: false };
  const verified = DonorEmailSchema.safeParse(actor.email ?? "");
  if (!verified.success) throw new ServiceError(400, NO_VERIFIED_EMAIL);
  return { donorEmail: verified.data, donorNoEmail: false };
}

/** "I am the donor" checks the profile name with the donor schema donations uses, and stores it as parsed. */
function donorNames(donor: DonorInput, actor: ReceiptPrincipal) {
  const email = donorEmail(donor, actor);
  if (!("self" in donor)) return { donorFirstName: donor.firstName, donorLastName: donor.lastName, donorCompanyName: donor.companyName || null, ...email };
  const profile = InKindDonorFieldsSchema.pick({ firstName: true, lastName: true }).safeParse({ firstName: actor.firstName, lastName: actor.lastName });
  if (!profile.success) {
    throw new ServiceError(400, `Your profile name can't be used as the donor: it needs a first and last name, each up to ${DONOR_NAME_MAX} characters. Fix your profile name, or enter the donor's name.`);
  }
  return { donorFirstName: profile.data.firstName, donorLastName: profile.data.lastName, donorCompanyName: null, ...email };
}

function ocrDetail(data: OcrData) {
  return {
    retailer: data.retailer,
    receiptNumber: data.receiptNumber ?? null,
    orderNumber: data.orderNumber ?? null,
    receiptDate: data.receiptDate,
    currency: data.currency,
    shippingCents: toCents(data.shipping),
    taxCents: toCents(data.tax),
    tipCents: toCents(data.tip),
    feeCents: toCents(data.fee),
    discountCents: toCents(data.discount),
    receiptTotalCents: data.receiptTotal === null ? null : toCents(data.receiptTotal),
  };
}

type ReadDetail = ReturnType<typeof ocrDetail>;

const FIELD_EDIT = "field_edit" satisfies ReceiptAuditAction;

/** The details and lines a person typed or corrected, from the receipt's audited edits. */
async function handEdited(tx: Tx, id: string): Promise<{ fields: ReadonlySet<string>; lines: boolean }> {
  const edits = await tx.receiptAuditLog.findMany({
    where: { receiptId: id, action: { in: [FIELD_EDIT, "line_added", "line_deleted"] satisfies ReceiptAuditAction[] } },
    select: { action: true, fieldChanged: true, lineItemId: true },
  });
  return {
    fields: new Set(edits.flatMap((e) => (e.action === FIELD_EDIT && e.lineItemId === null && e.fieldChanged ? [e.fieldChanged] : []))),
    lines: edits.some((e) => e.lineItemId !== null || e.action !== FIELD_EDIT),
  };
}

/** A reading's details without the fields a person set, which stay as they typed them. */
function unedited(detail: ReadDetail, edited: ReadonlySet<string>): Partial<ReadDetail> {
  const fill: Partial<ReadDetail> = { ...detail };
  const isDetail = (field: string): field is keyof ReadDetail => field in fill;
  for (const field of edited) if (isDetail(field)) delete fill[field];
  return fill;
}

type LineInput = { description: string; partNumber?: string | null; manufacturer?: string | null; quantity?: number; unitPrice?: number; totalPrice?: number; isDelayed?: boolean };
/** A line as read or typed; a printed or typed total is stored as given, otherwise quantity × unit price rounded. */
const toLine = (li: LineInput): NewLine => ({
  description: li.description,
  partNumber: li.partNumber,
  manufacturer: li.manufacturer,
  quantity: li.quantity ?? 1,
  unitPriceCents: toCents(li.unitPrice),
  totalPriceCents: li.totalPrice === undefined ? undefined : toCents(li.totalPrice),
  isDelayed: li.isDelayed,
});

const OCR_CALL = "ocr_call" satisfies ReceiptAuditAction;
const OCR_CALL_REFUNDED = "ocr_call_refunded" satisfies ReceiptAuditAction;
const OCR_ALLOWANCE_RESET = "ocr_allowance_reset" satisfies ReceiptAuditAction;

/**
 * Spends one of the caller's daily model calls, or refuses with 429. Each call is an audit row,
 * so the count survives restarts and is shared by every app process; a per-person lock keeps
 * concurrent requests from all passing the same check. The window starts a day ago, or at the
 * person's latest allowance reset if that is later. A refund row names the call it gives back,
 * and counts only while that call is in the window. Returns the call's row id.
 */
async function reserveOcrCall(actor: Actor): Promise<number> {
  const { ocrCallsPerPersonPerDay } = limits();
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${`receipt-ocr:${actor.id}`}, 0))`;
    const dayAgo = new Date(Date.now() - DAY_MS);
    const reset = await tx.receiptAuditLog.findFirst({
      where: { action: OCR_ALLOWANCE_RESET, fieldChanged: "person", valueBefore: String(actor.id), changedAt: { gt: dayAgo } },
      orderBy: { changedAt: "desc" },
      select: { changedAt: true },
    });
    const calls = await tx.receiptAuditLog.findMany({
      where: { userId: actor.id, action: OCR_CALL, changedAt: { gt: reset?.changedAt ?? dayAgo } },
      select: { id: true },
    });
    const refunds = await tx.receiptAuditLog.count({
      where: { userId: actor.id, action: OCR_CALL_REFUNDED, fieldChanged: OCR_CALL, valueBefore: { in: calls.map((c) => String(c.id)) } },
    });
    if (calls.length - refunds >= ocrCallsPerPersonPerDay) {
      throw new ServiceError(429, "You have reached today's limit for automatic reading. Type the details, or try again tomorrow.");
    }
    const call = await tx.receiptAuditLog.create({ data: { receiptId: null, userId: actor.id, username: actor.name, action: OCR_CALL } });
    return call.id;
  });
}

const ResetReasonSchema = z.object({ reason: z.string().trim().min(1, "A reason is required").max(MAX_REASON) }).strict();

/**
 * Finance or the Board gives `personId` a full reading allowance from now: one audit row naming
 * the person, the actor and the reason, which `reserveOcrCall` counts from.
 */
async function resetOcrAllowance(personId: number, raw: unknown): Promise<{ personId: number }> {
  const parsed = ResetReasonSchema.safeParse(raw);
  if (!parsed.success) throw new ServiceError(400, parsed.error.issues.map((i) => i.message).join("; "));
  const actor = await requireActor();
  if (!(await ports().reimbursees.byId(personId))) throw new ServiceError(404, "No such person");
  await db.receiptAuditLog.create({
    data: { receiptId: null, userId: actor.id, username: actor.name, action: OCR_ALLOWANCE_RESET, fieldChanged: "person", valueBefore: String(personId), valueAfter: parsed.data.reason },
  });
  return { personId };
}

type OcrFailure = Extract<OcrResult, { success: false }>;

/** What the submitter reads on a receipt OCR could not read, by the failure's kind. */
export function ocrFailureNote({ kind, error }: OcrFailure): string {
  switch (kind) {
    case "system":
      return `Automatic reading is unavailable right now: ${error}. Press "Read it again" later, or type the details.`;
    case "connection":
      return `Automatic reading is switched off until an administrator reconnects it: ${error}. Type the details, or press "Read it again" once it is back.`;
    case "settings":
      return `Automatic reading isn't set up, so type the details.`;
    case "data":
      return `This receipt couldn't be read automatically: ${error}. Type the details.`;
    case "bug":
      return `Automatic reading failed unexpectedly, and it has been reported. Type the details, or press "Read it again".`;
  }
}

/**
 * Read the file from `auto_upload` and land in `uploaded` or `ocr_failed`. A reader call still out at
 * `deadline` (epoch ms) throws DeadlineError and leaves the receipt in `auto_upload`; a store read
 * still out then is a store failure.
 */
async function applyOcr(id: string, actor: Actor, deadline = Infinity): Promise<void> {
  const file = await db.receipt.findUniqueOrThrow({ where: { id }, select: { fileKey: true, mimeType: true, rotation: true } });
  // A missing file reads as null; a store outage throws.
  const stored = await readStoredFile(file.fileKey, deadline).then(
    (bytes): Uint8Array | OcrFailure => bytes ?? { success: false, kind: "data", error: "the receipt file is missing" },
    (err: unknown): OcrFailure => {
      console.error(`[receipt] could not read the file of ${id}:`, err);
      return { success: false, kind: "system", error: "the receipt file could not be fetched from storage" };
    },
  );
  const raw: OcrResult = stored instanceof Uint8Array
      ? await byDeadline(deadline, "the receipt reader", () => ports().ocr.extract(Buffer.from(stored), file.mimeType, file.rotation))
      : stored;
  const parsed = raw.success ? OcrDataSchema.safeParse(raw.data) : null;
  const result: OcrResult = !raw.success
    ? raw
    : parsed?.success
      ? { success: true, data: parsed.data }
      : { success: false, kind: "data", error: "the reader's answer was out of bounds" };
  if (result.success) {
    const orgId = await getOrgId();
    const landed = await db.$transaction(async (tx) => {
      const edited = await handEdited(tx, id);
      const moved = await apply(tx, receiptMachine, { id, orgId }, "ocrSucceeded", {
        actor,
        with: { ...unedited(ocrDetail(result.data), edited.fields), validationNotes: null },
        record: "none",
      });
      if (!moved.applied) {
        await audit(tx, id, actor, { action: "ocr_result_refused", valueAfter: "receipt left OCR while it was being read" });
        return false;
      }
      if (!edited.lines) {
        await tx.receiptLineItem.deleteMany({ where: { receiptId: id } });
        await tx.receipt.update({ where: { id }, data: { lineItems: { create: toLineRows(result.data.lineItems.map(toLine)) } } });
      }
      const kept = [...edited.fields, ...(edited.lines ? ["lineItems"] : [])];
      await audit(tx, id, actor, { action: READING_APPLIED, valueAfter: kept.length > 0 ? `kept as typed: ${kept.join(", ")}` : null });
      return true;
    });
    if (!landed) throw new ServiceError(409, "Receipt left OCR while it was being read");
  } else {
    await failOcr(id, actor, { notes: ocrFailureNote(result), action: `ocr_failed:${result.kind}`, reason: result.error });
  }
}

/** False while automatic reading is turned off. */
async function ocrIsOn(): Promise<boolean> {
  return (await getOrgSettings(await getOrgId())).ocrEnabled;
}

const ALLOWANCE_USED_NOTE = "Today's automatic reading allowance is used up. Will be read automatically tomorrow; you can type the details in the meantime.";

/** Notes on a queued receipt that it waits while automatic reading is turned off. */
async function pauseOcr(id: string): Promise<void> {
  await db.receiptDetail.updateMany({ where: { id, stage: "ocr_queued" }, data: { validationNotes: OCR_PAUSED_NOTE } });
}

/** Lands the receipt in `ocr_failed` from `auto_upload`; a reading's failure is audited as `ocr_failed:<kind>`. */
async function failOcr(id: string, actor: Actor, { notes, action, reason }: { notes: string; action: ReceiptAuditAction; reason: string }): Promise<void> {
  await apply(db, receiptMachine, { id, orgId: await getOrgId() }, "ocrFailed", {
    actor,
    with: { validationNotes: notes },
    record: (): AuditEntry => ({ action, valueAfter: reason }),
  });
}

/**
 * Puts a claimed receipt back in `ocr_queued` with the allowance note, keeping its `ocrQueuedAt`, so a
 * later drain reads it first once the allowance has room.
 */
async function delayOcr(id: string, actor: Actor): Promise<void> {
  await apply(db, receiptMachine, { id, orgId: await getOrgId() }, "delayOcr", {
    actor,
    with: { ocrStartedAt: null, validationNotes: ALLOWANCE_USED_NOTE },
    record: (): AuditEntry => ({ action: OCR_DELAYED, valueAfter: DAILY_LIMIT_REACHED }),
  });
}

/**
 * What became of one `readQueued` call: another reader took it, it was read, it waits for the
 * allowance, or it waits for reading to be turned back on.
 */
export type ReadOutcome = "taken" | "read" | "delayed" | "paused";

/**
 * Reads one queued receipt. With reading switched off it stays queued with the paused note, unless
 * `despiteSwitch`. The claim, a compare-and-set from `ocr_queued` to `auto_upload`, is the lock:
 * "taken" when another reader took it first. Reading then charges `reader`'s daily allowance; over
 * it, the receipt goes back to `ocr_queued` with its note, unread and charged nothing. A call still
 * out at `deadline` (epoch ms) throws and leaves the receipt in `auto_upload`, for the interrupted-OCR sweep.
 * A receipt read, or whose reading failed, then goes on as `afterReading` decides.
 */
export async function readQueued(id: string, reader: Actor, deadline = Infinity, { despiteSwitch = false } = {}): Promise<ReadOutcome> {
  if (!despiteSwitch && !(await ocrIsOn())) {
    await pauseOcr(id);
    return "paused";
  }
  const claimed = await apply(db, receiptMachine, { id, orgId: await getOrgId() }, "startOcr", { with: { ocrStartedAt: new Date() }, record: "none" });
  if (!claimed.applied) return "taken";
  try {
    await reserveOcrCall(reader);
  } catch (err) {
    if (!(isServiceError(err) && err.status === 429)) throw err;
    await delayOcr(id, reader);
    return "delayed";
  }
  await applyOcr(id, reader, deadline);
  await afterReading(id, reader);
  return "read";
}

/**
 * Decides each body of a mailed message still waiting at `uploaded`, once every other file of the
 * message has data (`messageFiles`): discarded when it repeats another receipt's total and date,
 * otherwise its flow runs. Answers the message's body ids.
 */
export async function settleMessage(orgId: string, gmailMessageId: string, actor: Actor | null): Promise<Set<string>> {
  const { receipts, ready } = await messageFiles(orgId, gmailMessageId);
  const others = receipts.filter((r) => !r.body).map((r) => r.id);
  for (const body of ready ? receipts : []) {
    if (!body.body || body.state !== "uploaded") continue;
    const discarded = await discardBodyCopy(body.id, others).catch((err: unknown) => {
      // The body stays its own receipt; finance discards it the ordinary way.
      console.error("[receipt] body copy check failed for one receipt:", err);
      return false;
    });
    if (!discarded) await runFlowLogged(body.id, actor);
  }
  return new Set(receipts.flatMap((r) => (r.body ? [r.id] : [])));
}

/** The mail message a receipt came from, or null for one that did not come by mail. */
const mailMessageOf = (receiptId: string) => db.receiptMailItem.findFirst({ where: { receiptId }, select: { orgId: true, gmailMessageId: true } });

/**
 * Runs a receipt's flow once it has data, or once its reading failed. A mailed receipt first
 * settles its message (`settleMessage`), so an attachment's duplicate check never meets a body that
 * copies it; a body's own flow runs only from there.
 */
async function afterReading(id: string, actor: Actor | null): Promise<void> {
  const message = await mailMessageOf(id);
  const bodies = message ? await settleMessage(message.orgId, message.gmailMessageId, actor) : new Set<string>();
  if (!bodies.has(id)) await runFlowLogged(id, actor);
}

/**
 * Withdraws a discarded or rejected receipt's donor from donations and settles the message of a
 * receipt that may just have stopped counting. Its change is already committed, so a failure here is
 * logged; a body left at `uploaded` meets the stuck sweep.
 */
async function afterLeaving(id: string, actor: Actor | null): Promise<void> {
  await sendDonorSync(id, actor);
  const message = await mailMessageOf(id);
  if (message) await settleLogged(message.orgId, message.gmailMessageId);
}

/** `settleMessage` after a committed change to the message, logging a failure in place of throwing it. */
export async function settleLogged(orgId: string, gmailMessageId: string): Promise<void> {
  await settleMessage(orgId, gmailMessageId, null).catch((err: unknown) => {
    console.error(`[receipt] settling mail message ${gmailMessageId} failed:`, err);
  });
}

/**
 * Starts reading a queued receipt without waiting for it. The returned promise never rejects;
 * callers leave it running.
 */
export function readInBackground(id: string, reader: Actor, options?: { despiteSwitch?: boolean }): Promise<void> {
  // ponytail: outlives the response on the long-lived server, as mail catch-up does. A process that
  // dies before the claim leaves the receipt queued for the daily drain; after it, for the sweep.
  const reading = readQueued(id, reader, Infinity, options)
    .then(() => undefined)
    .catch((err: unknown) => console.error(`[receipt] OCR failed for ${id}:`, err))
    .finally(() => readsInFlight.delete(reading));
  readsInFlight.add(reading);
  return reading;
}

/** Background readings not yet settled, so a test can wait for them. */
export const readsInFlight = new Set<Promise<void>>();

/**
 * A mailed file enters as an auto upload by its sender, queued to be read: the upload limits (counting
 * mailed receipts per person against the sender's mail limit), duplicate check and audit of a manual
 * upload. `ledger` runs inside the insert, so the receipt and its mail-ledger row exist together or not
 * at all. With reading switched off it waits with the paused note. `uploadLimits: false`
 * skips the daily upload limits for this one file, for a deferred file finance releases.
 * `mailAllowance: false` checks the manual upload limits in place of the mail limit, for a file
 * finance assigns. `heldFileKey` names the mail item's object, deleted once the insert has committed.
 * A file-store call still out at `deadline` (epoch ms) is abandoned.
 */
export async function intakeMailedReceipt(
  actor: ReceiptPrincipal,
  file: Buffer,
  mimeType: string,
  ledger: (tx: Tx, receiptId: string) => Promise<unknown>,
  {
    uploadLimits = true,
    mailAllowance = true,
    heldFileKey = null,
    aroundInsert = (insert) => insert(),
    deadline = Infinity,
  }: { uploadLimits?: boolean; mailAllowance?: boolean; heldFileKey?: string | null; aroundInsert?: (insert: () => Promise<string>) => Promise<string>; deadline?: number } = {},
): Promise<string> {
  const id = await aroundInsert(async () => insertReceipt({
    orgId: await getOrgId(),
    actor,
    file,
    mimeType,
    core: { intakeSource: "email" },
    detail: { state: "ocr_queued", ocrQueuedAt: new Date() },
    lines: [],
    auditAction: "mail_intake",
    limits: uploadLimits ? limits() : undefined,
    mailLimit:
      uploadLimits && mailAllowance
        ? actor.raisedMailLimit
          ? limits().mailUploadsPerRaisedPersonPerDay
          : limits().mailUploadsPerPersonPerDay
        : undefined,
    afterInsert: ledger,
  }));
  await deleteStoredFiles([heldFileKey], deadline);
  if (!(await ocrIsOn())) await pauseOcr(id);
  return id;
}

/**
 * Discard a mailed body receipt when its reading has the same total and date as a receipt from
 * the same message; a reading missing either keeps it. A system step, audited naming the match.
 * Receipts the body held as a possible duplicate are re-checked once it is gone. The match is
 * checked again under row locks, so a body or match changed since it was read is kept.
 */
async function discardBodyCopy(id: string, siblingIds: string[]): Promise<boolean> {
  const orgId = await getOrgId();
  const row = await receiptRepo.find(id, orgId);
  if (!row || !isBodyCopyCandidate(row) || siblingIds.length === 0) return false;
  const siblings = await receiptRepo.list({ id: { in: siblingIds }, orgId });
  const match = siblings.find((s) => sameReading(s, row));
  if (!match) return false;
  assertMove(row, "discard");
  const held = await memberIds(orgId, id);
  const discarded = await db.$transaction(async (tx) => {
    await lockReceipts(tx, orgId, [id, match.id]);
    const body = await receiptRepo.find(id, orgId, tx);
    const sibling = await receiptRepo.find(match.id, orgId, tx);
    if (!body || !sibling || body.state !== row.state || !isBodyCopyCandidate(body) || !sameReading(sibling, body)) return false;
    // The audit row marks the copy for checkDuplicate, so it commits with the state change.
    await receiptRepo.move(body, "discard", { audit: { action: BODY_COPY_DISCARDED, valueAfter: `same as attachment ${match.id}` } }, null, tx);
    return true;
  });
  if (discarded) {
    await sendDonorSync(id, null);
    await recheck(orgId, held, null);
  }
  return discarded;
}

/** A body still undelivered whose reading has both a total and a date. */
const isBodyCopyCandidate = (r: ReceiptRow) => r.receiptTotalCents != null && !!r.receiptDate && !r.pushedAt;

const sameReading = (a: ReceiptRow, b: ReceiptRow) => a.receiptTotalCents === b.receiptTotalCents && a.receiptDate === b.receiptDate;

/**
 * The person the uploader names as reimbursee: themselves unless they picked a live adult, or
 * added a non-member, which only finance, operations or the board may do. A new person whose name
 * someone on file has, unless that is a known child, is refused until the uploader acknowledges it.
 */
async function namedReimbursee(
  actor: ReceiptPrincipal,
  { reimburseePersonId: personId, newReimbursee }: Pick<z.output<typeof UploadInputSchema>, "reimburseePersonId" | "newReimbursee">,
): Promise<ReimburseeOption> {
  if (newReimbursee) {
    if (!actor.addsPeople) throw new ServiceError(403, "Only finance, operations or the board may add someone who is not on file");
    const sameName = newReimbursee.acknowledgeSameName ? [] : await ports().reimbursees.named(newReimbursee.name);
    if (sameName.length > 0) {
      const found = { canPick: sameName.some((p) => p.isAdult), ageMissing: sameName.some((p) => !p.isAdult) };
      throw new ServiceError(409, sameNameMessage(newReimbursee.name, found), SAME_NAME_CODE);
    }
    return ports().reimbursees.addNonMemberAdult(newReimbursee.name, actor.id);
  }
  if (personId === undefined || personId === actor.id) {
    return { id: actor.id, name: actor.name ?? `${actor.firstName} ${actor.lastName}` };
  }
  const person = await ports().reimbursees.byId(personId);
  if (!person) throw new ServiceError(400, "The person to reimburse was not found");
  if (!person.isAdult) throw new ServiceError(400, `${person.name} cannot be reimbursed: only an adult can be`);
  return { id: person.id, name: person.name };
}

/** At most this many people answer one reimbursee search. */
const REIMBURSEE_SEARCH_LIMIT = 20;

/** A reimbursement the person reimbursed confirms, not its uploader: someone else is reimbursed. */
function reimburseeConfirms<R extends Pick<ReceiptRow, "needsReimbursement" | "reimburseePersonId" | "uploadedByUserId">>(row: R): row is R & { reimburseePersonId: number } {
  return row.needsReimbursement && row.reimburseePersonId != null && row.reimburseePersonId !== row.uploadedByUserId;
}

/** A reimbursement waiting for the confirmation that signs it, as the confirming person reads it. */
async function confirmationView(row: ReceiptRow & { reimburseePersonId: number }, onBehalf: boolean, changedFields: string[]) {
  const lines = await receiptRepo.listLineItems(row.id);
  return {
    id: row.id,
    reimburseePersonId: row.reimburseePersonId,
    state: row.state,
    retailer: row.retailer,
    receiptDate: row.receiptDate,
    currency: row.currency,
    shippingCents: row.shippingCents,
    taxCents: row.taxCents,
    tipCents: row.tipCents,
    feeCents: row.feeCents,
    discountCents: row.discountCents,
    receiptTotalCents: row.receiptTotalCents,
    usdTotalCents: row.usdTotalCents,
    onBehalf,
    changedFields,
    lineItems: lines.map((li) => ({
      id: li.id,
      reimburseePersonId: row.reimburseePersonId,
      lineNumber: li.lineNumber,
      description: li.description,
      quantity: li.quantity,
      unitPriceCents: li.unitPriceCents,
      totalPriceCents: li.totalPriceCents,
      isDelayed: li.isDelayed,
    })),
  };
}

/**
 * How `actor` may confirm this reimbursement: as the person reimbursed, or as a Board member on
 * behalf of a reimbursee with no account, if no party to the receipt; else null.
 */
async function confirmerRole(row: Parties, actor: ReceiptPrincipal): Promise<"self" | "on_behalf" | null> {
  const reimburseePersonId = row.reimburseePersonId;
  if (reimburseePersonId == null) return null;
  if (reimburseePersonId === actor.id) return "self";
  return (await confirmableOnBehalf([{ ...row, reimburseePersonId }], actor)).length > 0 ? "on_behalf" : null;
}

/**
 * The rows `actor` may confirm as a Board member on behalf of a reimbursee with no account: none
 * reimbursing the actor, and none the actor or their household is party to. A party naming nobody
 * live refuses the row. Three host reads, however many rows.
 */
async function confirmableOnBehalf<R extends Parties & { reimburseePersonId: number }>(rows: R[], actor: ReceiptPrincipal): Promise<R[]> {
  const others = actor.isBoardMember ? rows.filter((r) => r.reimburseePersonId !== actor.id) : [];
  if (others.length === 0) return [];
  const noAccount = new Set(await ports().reimbursees.withoutAccount([...new Set(others.map((r) => r.reimburseePersonId))]));
  const accountless = others.filter((r) => noAccount.has(r.reimburseePersonId));
  const conflicted = await conflictsOf(accountless, actor.id);
  return accountless.filter((r) => !conflicted(r));
}

/**
 * Reimbursements a Board member may confirm on behalf of a reimbursee with no account, before
 * finance and once their expense exists, with what finance changed; none the member is party to,
 * and none whose expense refuses them the submitter seat.
 */
async function onBehalfConfirmations(actor: ReceiptPrincipal): Promise<{ rows: Array<ReceiptRow & { reimburseePersonId: number }>; changed: Map<string, string[]> }> {
  if (!actor.isBoardMember) return { rows: [], changed: new Map() };
  const orgId = await getOrgId();
  const awaited = await awaitedConfirmations();
  const reimburseeOnExpense = new Map(awaited.map((a) => [a.receiptId, a.reimburseePersonId]));
  const inReview = await receiptRepo.list({ orgId, needsReimbursement: true, reimburseePersonId: { not: null }, details: { stage: "submitter_review" } });
  const sent = await receiptRepo.list({ orgId, id: { in: awaited.map((a) => a.receiptId) } });
  // Once the expense exists, its reimbursee is the one confirming: finance may have named them there.
  const candidates = [
    ...inReview.map((r) => ({ ...r, reimburseePersonId: r.reimburseePersonId! })),
    ...sent.map((r) => ({ ...r, reimburseePersonId: reimburseeOnExpense.get(r.id)! })),
  ];
  const onBehalf = await confirmableOnBehalf(candidates, actor);
  const sentIds = new Set(sent.map((r) => r.id));
  const signable = new Set(await ports().submitterConfirmations.confirmable(onBehalf.filter((r) => sentIds.has(r.id)).map((r) => r.id), actor.id));
  const rows = onBehalf.filter((r) => !sentIds.has(r.id) || signable.has(r.id));
  return { rows, changed: new Map(awaited.map((a) => [a.receiptId, a.changedFields])) };
}

/**
 * What waits on expense, with the live reimbursee; `storedReimburseeId` is the id expense knows them by.
 * Given stored reimbursee ids, only what waits on them.
 */
async function awaitedConfirmations(storedReimburseeIds?: number[]) {
  const confirmations = ports().submitterConfirmations;
  const awaited = await (storedReimburseeIds ? confirmations.awaitingFor(storedReimburseeIds) : confirmations.awaiting());
  const live = await liveIds(awaited.map((a) => a.reimburseePersonId));
  return awaited.map((a) => ({ ...a, storedReimburseeId: a.reimburseePersonId, reimburseePersonId: live.get(a.reimburseePersonId) ?? a.reimburseePersonId }));
}

/** Reimbursements in submitter review that this person confirms, under any id a row may hold for them. */
async function inReviewFor(personId: number): Promise<Prisma.ReceiptWhereInput> {
  const [orgId, ids] = await Promise.all([getOrgId(), ports().personIds.storedIdsOf(personId)]);
  return { orgId, needsReimbursement: true, reimburseePersonId: { in: ids }, uploadedByUserId: { notIn: ids }, details: { stage: "submitter_review" } };
}

/**
 * Reimbursements in submitter review that this person both uploaded and is reimbursed for, less any
 * whose missing details would refuse the confirmation.
 */
async function ownUploadsInReview(personId: number): Promise<Array<ReceiptRow & { reimburseePersonId: number }>> {
  const [orgId, ids] = await Promise.all([getOrgId(), ports().personIds.storedIdsOf(personId)]);
  const rows = await receiptRepo.list({ orgId, needsReimbursement: true, reimburseePersonId: { in: ids }, uploadedByUserId: { in: ids }, details: { stage: "submitter_review" } });
  return rows.filter((r): r is typeof r & { reimburseePersonId: number } => r.reimburseePersonId !== null && missingDetails(r).length === 0);
}

/** What waits on expense for this person's confirmation, with the fields finance changed. */
async function sentFor(personId: number): Promise<Map<string, string[]>> {
  const awaited = await awaitedConfirmations(await ports().personIds.storedIdsOf(personId));
  return new Map(awaited.filter((a) => a.reimburseePersonId === personId).map((a) => [a.receiptId, a.changedFields]));
}

/** Reimbursements waiting for this person's confirmation, before finance and once their expense exists. */
async function awaitingConfirmation(personId: number): Promise<{ inReview: ReceiptRow[]; sent: Map<string, string[]> }> {
  const [inReview, sent] = await Promise.all([inReviewFor(personId).then((where) => receiptRepo.list(where)), sentFor(personId)]);
  return { inReview, sent };
}

/** Refuses with a 409 a confirmation or an approval of figures other than the receipt's current ones. */
async function assertShown(row: ReceiptRow, shown: unknown, act: "confirm" | "approve", tx?: Tx): Promise<void> {
  if (showsFigures(shown, { ...row, lineItems: await receiptRepo.listLineItems(row.id, tx) })) return;
  throw new ServiceError(409, `This receipt changed since you opened it; check it and ${act} again`);
}

/** Moves a receipt on from submitter review as confirmed, when its figures under the row lock are the ones shown. */
async function confirmShown(row: ReceiptRow, shown: unknown, detail: ReceiptMove["detail"], actor: ReceiptPrincipal, onBehalf: string | null = null): Promise<void> {
  await db.$transaction(async (tx) => {
    const locked = await lockReceipt(tx, row);
    // A receipt that has left the state it was read in is refused by the move itself.
    if (locked?.state === row.state) await assertShown(locked, shown, "confirm", tx);
    await step(row, "confirmBySubmitter", { detail }, actor, "submitter_review_confirmed", onBehalf, tx);
  });
}

/** Runs the flow after a step that has committed. A failure is recorded on the receipt as `flow_error`, so the step still answers as done. */
async function runFlowLogged(id: string, actor: Actor | null): Promise<void> {
  await runFullFlow(id, actor).catch((err: unknown) => {
    console.error(`[receipt] pipeline failed for ${id}:`, err);
  });
}

/** Finance refuses an open receipt with a reason, recorded as its finance review, and owes its outcome email. */
async function rejectAsFinance(row: ReceiptRow, note: string, actor: ReceiptPrincipal, tx: Tx): Promise<void> {
  const reasons = row.state === "financial_review" ? await financialReviewReasons(row, await getOrgSettings(row.orgId)) : [];
  const set = { core: recordFinanceReview("rejected", row, reasons, actor, note, new Date()), detail: { validationNotes: note } };
  await step(row, "reject", set, actor, "reject_financial", note, tx);
  await oweOutcomeNotice(tx, row.orgId, row.id, "receipt_rejected");
}

// ── Duplicate groups ───────────────────────────────────────────────────────────

const ENDED: ReadonlySet<string> = new Set(["receipt_finalized", "rejected", "discarded"]);

type PairKind = "different" | "copy_of";

const livePairIds = (members: DuplicateMember[]) => members.filter((m) => m.state !== "discarded").map((m) => m.id);
const pairOf = (a: string, b: string) => (a < b ? { receiptId: a, otherReceiptId: b } : { receiptId: b, otherReceiptId: a });

/**
 * Records one pair decision, replacing any earlier one for the pair. The pair table keeps only
 * the latest, so each decision is also audited on both receipts.
 */
async function decidePair(tx: Tx, orgId: string, a: string, b: string, kind: PairKind, actor: ReceiptPrincipal, copyReceiptId: string | null = null): Promise<void> {
  const pair = pairOf(a, b);
  const decision = { kind, copyReceiptId, decidedByUserId: actor.id, decidedAt: new Date() };
  await tx.receiptPairDecision.upsert({ where: { receipt_pair_decisions_pair_unique: pair }, create: { orgId, ...pair, ...decision }, update: decision });
  const action = kind === "different" ? "duplicate_pair_different" : "duplicate_pair_copy_of";
  await audit(tx, a, actor, { action, valueAfter: b });
  await audit(tx, b, actor, { action, valueAfter: a });
}

/** Row locks on the receipts a decision covers, in id order so two deciders never deadlock. */
async function lockReceipts(tx: Tx, orgId: string, ids: string[]): Promise<void> {
  await tx.$queryRaw`SELECT id FROM receipt_details WHERE org_id = ${orgId} AND id = ANY(${[...new Set(ids)].sort()}) ORDER BY id FOR UPDATE`;
}

/** Nobody decides a group in which they are conflicted on any member, the viewed receipt first. */
async function refuseConflictedMember(row: ReceiptRow, memberIds: string[], actor: ReceiptPrincipal, attempted: string): Promise<void> {
  await refuseSelfDecision(row, actor, attempted);
  for (const member of await receiptRepo.list({ orgId: row.orgId, id: { in: memberIds.filter((m) => m !== row.id) } })) {
    await refuseSelfDecision(member, actor, attempted);
  }
}

/** The 409 for a group that changed after the panel was drawn, naming the change. */
async function staleGroup(tx: Tx, shown: string[], current: string[]): Promise<ServiceError> {
  const added = current.filter((id) => !shown.includes(id));
  const gone = shown.filter((id) => !current.includes(id));
  const named = await describeReceipts(tx, [...added, ...gone]);
  const list = (ids: string[]) => ids.map((id) => named.get(id) ?? "a receipt").join("; ");
  if (added.length > 0) return new ServiceError(409, `A new possible copy arrived after you opened this: ${list(added)}`);
  if (gone.length > 0) return new ServiceError(409, `This group changed after you opened it: ${list(gone)} left it`);
  return new ServiceError(409, "This group was decided after you opened it");
}

const DECIDED_SINCE = "This receipt was decided after you opened it";

/**
 * Re-runs each held receipt left with no undecided match; one still matching stays held.
 * A receipt another request moved meanwhile is left to that request. A null actor is a system
 * re-check, for a change that was not a decision on the group.
 */
async function recheck(orgId: string, ids: string[], actor: Actor | null): Promise<void> {
  for (const id of ids) {
    const row = await receiptRepo.find(id, orgId);
    if (row?.state !== "duplicate_flagged" || (await checkDuplicate(row))) continue;
    try {
      await step(row, "clearDuplicate", { detail: { duplicateFlaggedAt: null } }, actor, "duplicate_cleared");
    } catch (e) {
      if (isServiceError(e) && e.status === 409) continue;
      throw e;
    }
    await runFlowLogged(id, actor);
  }
}

/** The ids of every member of a receipt's group, to re-check once it changes. */
async function memberIds(orgId: string, id: string): Promise<string[]> {
  return ((await computeGroup(orgId, id))?.members ?? []).map((m) => m.id).filter((m) => m !== id);
}

/**
 * A decision that settles the whole group. The group is recomputed under row locks in the
 * transaction and must still be exactly the live members the panel showed, with the viewed
 * receipt still open; otherwise nothing is written and the answer is 409. Every member is
 * re-checked once it commits. A viewed receipt still held after the re-check answers 409 naming
 * what holds it, so a success never leaves it held.
 */
async function decideGroup(
  id: string,
  shownIds: string[],
  attempted: string,
  done: string,
  decide: (tx: Tx, viewed: ReceiptRow, members: DuplicateMember[], actor: ReceiptPrincipal) => Promise<void>,
) {
  const shown = parse(z.array(z.string().min(1)).min(1), shownIds);
  const actor = await requireActor();
  const row = await loadForChange(id, "finance", actor);
  const covered = [...new Set([...shown, ...(await memberIds(row.orgId, id))])].filter((m) => m !== id);
  await refuseConflictedMember(row, covered, actor, attempted);
  const decided = await db.$transaction(async (tx) => {
    await lockReceipts(tx, row.orgId, [id, ...covered]);
    const group = await computeGroup(row.orgId, id, tx);
    const viewed = group?.members.find((m) => m.id === id);
    if (!group || !viewed || ENDED.has(viewed.state)) throw new ServiceError(409, DECIDED_SINCE);
    const live = livePairIds(group.members);
    if (live.length !== new Set(shown).size || !live.every((m) => shown.includes(m))) throw await staleGroup(tx, shown, live);
    await decide(tx, row, group.members, actor);
    return live;
  });
  await sendOutcomeNotices(decided);
  await recheck(row.orgId, decided, actor);
  for (const member of decided) await afterLeaving(member, actor);
  const after = await load(id, "finance", actor);
  const holder = after.state === "duplicate_flagged" ? await checkDuplicate(after) : null;
  if (holder) {
    const named = (await describeReceipts(db, [holder])).get(holder) ?? "another receipt";
    throw new ServiceError(409, `${done}, but this receipt is still held beside ${named}, which arrived or changed meanwhile`);
  }
  return after;
}

/**
 * What only a read adds to a group: each uploader's name, and how a finalized member's expense
 * ended. Kept apart from the group itself, which also runs under a decision's row locks.
 */
async function readableGroup(orgId: string, group: DuplicateGroup): Promise<DuplicateGroup> {
  const ids = group.members.map((m) => m.id);
  const [parties, outcomes] = await Promise.all([receiptRepo.listParties({ orgId, id: { in: ids } }), purchaseOutcomes(group.members)]);
  const uploaderOf = new Map(parties.map((p) => [p.id, p.uploadedByUserId]));
  const names = await ports().personNames.namesOf([...new Set(uploaderOf.values())]);
  const label = (m: DuplicateMember): string => {
    if (m.state !== "receipt_finalized") return m.label;
    if (!outcomes) return `${m.label} · expense status unavailable`;
    const money = outcomes.get(m.id)?.money;
    if (money?.status !== "line_rejected") return m.label;
    return money.notes.length > 0 ? `${EXPENSE_REJECTED}: ${money.notes.join("; ")}` : EXPENSE_REJECTED;
  };
  return {
    ...group,
    members: group.members.map((m) => ({ ...m, label: label(m), uploaderName: names.get(uploaderOf.get(m.id) ?? -1) ?? null })),
  };
}

type WaitingGroup = { held: ReceiptRow; heldAt: Date | null; members: Array<{ id: string; state: string }> };

/** The groups waiting on finance, oldest hold first. A held receipt with no match left is a group of one. */
async function waitingGroups(orgId: string): Promise<WaitingGroup[]> {
  const held = await receiptRepo.list({ orgId, details: { stage: "duplicate_flagged" } });
  held.sort((a, b) => a.uploadedAt.getTime() - b.uploadedAt.getTime());
  const seen = new Set<string>();
  const groups: WaitingGroup[] = [];
  for (const row of held) {
    if (seen.has(row.id)) continue;
    const members = await liveGroup(orgId, row.id);
    members.forEach((m) => seen.add(m.id));
    const ids = new Set(members.map((m) => m.id));
    const times = held.filter((h) => ids.has(h.id) && h.duplicateFlaggedAt).map((h) => (h.duplicateFlaggedAt as Date).getTime());
    groups.push({ held: row, heldAt: times.length > 0 ? new Date(Math.min(...times)) : null, members });
  }
  return groups.sort((a, b) => (a.heldAt?.getTime() ?? 0) - (b.heldAt?.getTime() ?? 0));
}

/** The viewer's own other copy of an open receipt they uploaded, earliest first, with its uploader; never another person's. */
async function ownCopyNotice(row: ReceiptRow, actor: ReceiptPrincipal): Promise<{ matchId: string; uploadedAt: Date; uploadedByUserId: number } | null> {
  if (ENDED.has(row.state)) return null;
  const others = ((await computeGroup(row.orgId, row.id))?.members ?? []).filter((m) => m.id !== row.id && m.state !== "discarded").map((m) => m.id);
  if (others.length === 0) return null;
  const mine = await receiptRepo.list({ orgId: row.orgId, id: { in: others }, uploadedByUserId: { in: await ports().personIds.storedIdsOf(actor.id) } });
  const [first] = mine.sort((a, b) => a.uploadedAt.getTime() - b.uploadedAt.getTime());
  return first ? { matchId: first.id, uploadedAt: first.uploadedAt, uploadedByUserId: first.uploadedByUserId } : null;
}

/** The kept receipt of each row rejected as a copy, as the group labels it. */
async function copiesOf(orgId: string, rows: ReceiptRow[]): Promise<Map<string, { copyOfId: string; copyOfLabel: string }>> {
  const rejected = rows.filter((r) => r.state === "rejected").map((r) => r.id);
  const found = new Map<string, { copyOfId: string; copyOfLabel: string }>();
  if (rejected.length === 0) return found;
  const copies = await db.receiptPairDecision.findMany({ where: { orgId, kind: "copy_of", copyReceiptId: { in: rejected } }, select: { copyReceiptId: true } });
  for (const id of new Set(copies.flatMap((c) => c.copyReceiptId ?? []))) {
    const member = (await computeGroup(orgId, id))?.members.find((m) => m.id === id);
    if (member?.copyOfId && member.label.startsWith(REJECTED_AS_COPY)) {
      found.set(id, { copyOfId: member.copyOfId, copyOfLabel: member.label.slice(REJECTED_AS_COPY.length) });
    }
  }
  return found;
}

export const receiptService = {
  resetOcrAllowance,

  /**
   * Upload a receipt. With `details` it is manual: insert at `uploaded` and run the pipeline.
   * Without, it is auto: insert at `ocr_queued` and answer, then read it after the response.
   */
  async upload(file: Buffer, declaredType: string, rawInput: unknown, checkDonor?: DonorCheck) {
    const actor = await requireActor();
    const input = parse(UploadInputSchema, rawInput);
    const check = checkReceiptFile(file, declaredType);
    if (!check.ok) throw new ServiceError(400, check.error);
    if (input.needsReimbursement && !actor.isAdult) throw new ServiceError(400, "Reimbursement is not available for this account");
    await checkTypedDonor(input, checkDonor);

    const reimbursee = input.needsReimbursement ? await namedReimbursee(actor, input) : null;
    const reimbursement = reimbursee
      ? { needsReimbursement: true, reimbursementFor: reimbursee.name, reimburseePersonId: reimbursee.id }
      : {};
    const inKind = input.isInKind && input.donor ? { isInKind: true, donorSync: "pending", ...donorNames(input.donor, actor) } : {};
    const d = input.details;
    const id = await insertReceipt({
      orgId: await getOrgId(),
      actor,
      file,
      mimeType: check.mimeType,
      core: { ...reimbursement, ...inKind, intakeSource: "upload" },
      detail: d
        ? {
            retailer: d.retailer,
            receiptDate: d.receiptDate,
            currency: d.currency || DEFAULT_CURRENCY,
            shippingCents: toCents(d.shipping),
            taxCents: toCents(d.tax),
            tipCents: toCents(d.tip),
            feeCents: toCents(d.fee),
            discountCents: toCents(d.discount),
            receiptTotalCents: toCents(d.receiptTotal),
            state: "uploaded",
          }
        : { state: "ocr_queued", ocrQueuedAt: new Date() },
      lines: d ? d.lineItems.map(toLine) : [],
      auditAction: "uploaded",
      limits: limits(),
      afterInsert: reimbursee
        ? (tx, receiptId) =>
            audit(tx, receiptId, actor, { action: "reimbursee_named", fieldChanged: "reimburseePersonId", valueAfter: String(reimbursee.id) })
        : undefined,
    });

    if (input.isInKind) await sendDonorSync(id, actor);
    if (d) {
      await runFlowLogged(id, actor);
      return toSubmitterView(await load(id, "submitter", actor));
    }
    if (!(await ocrIsOn())) await pauseOcr(id);
    // Answers as saved, waiting to be read; the reading starts once the answer is read back.
    const view = toSubmitterView(await load(id, "submitter", actor));
    void readInBackground(id, actor);
    return view;
  },

  async edit(id: string, access: Access, rawUpdates: unknown) {
    const actor = await requireActor();
    const updates = parse(EditReceiptSchema, rawUpdates);
    const row = await loadForChange(id, access, actor);
    if (!EDITABLE.has(row.state)) throw new ServiceError(400, EDIT_STATE_MESSAGE);
    const asSubmitter = (await writeAccess(row, access, actor, "edit")) === "submitter";

    const next = {
      retailer: updates.retailer,
      receiptDate: updates.receiptDate,
      currency: updates.currency,
      shippingCents: updates.shipping === undefined ? undefined : toCents(updates.shipping),
      taxCents: updates.tax === undefined ? undefined : toCents(updates.tax),
      tipCents: updates.tip === undefined ? undefined : toCents(updates.tip),
      feeCents: updates.fee === undefined ? undefined : toCents(updates.fee),
      discountCents: updates.discount === undefined ? undefined : toCents(updates.discount),
      receiptTotalCents: updates.receiptTotal === undefined ? undefined : toCents(updates.receiptTotal),
    };

    await db.$transaction(async (tx) => {
      const locked = await lockForEdit(tx, row, EDITABLE, EDIT_STATE_MESSAGE);
      const changed = Object.entries(next).filter(
        ([k, v]) => v !== undefined && String(locked[k as keyof typeof next]) !== String(v),
      );
      if (changed.length === 0) return;
      // A submitter's tax or date correction needs a fresh finance review.
      const reopensReview = asSubmitter && changed.some(([field]) => SUBMITTER_CORRECTION_FIELDS.includes(field));
      await tx.receiptDetail.update({ where: { id }, data: reopensReview ? { ...next, approvedAt: null } : next });
      if (reopensReview) await tx.receiptFinanceReview.deleteMany({ where: { receiptId: id } });
      await afterEdit(tx, locked, actor, changed.map(([field]) => field));
      for (const [field, after] of changed) {
        await audit(tx, id, actor, {
          action: "field_edit",
          fieldChanged: field,
          valueBefore: String(locked[field as keyof typeof next]),
          valueAfter: String(after),
        });
      }
    });
    return load(id, access, actor);
  },

  async addLine(id: string, access: Access, rawLine: unknown) {
    const actor = await requireActor();
    const line = parse(AddLineItemSchema, rawLine);
    const row = await loadForChange(id, access, actor);
    const stateMessage = "Can only add lines in ocr_queued, ocr_failed, validation_failed or submitter_review state";
    if (!EDITABLE.has(row.state)) throw new ServiceError(400, stateMessage);
    await writeAccess(row, access, actor, "add line");
    return db.$transaction(async (tx) => {
      const locked = await lockForEdit(tx, row, EDITABLE, stateMessage);
      const count = await tx.receiptLineItem.count({ where: { receiptId: id } });
      if (count >= 200) throw new ServiceError(400, "At most 200 line items");
      const last = await tx.receiptLineItem.aggregate({ where: { receiptId: id }, _max: { lineNumber: true } });
      const [data] = toLineRows([{ ...toLine(line), lineNumber: (last._max.lineNumber ?? 0) + 1 }]);
      const created = await tx.receiptLineItem.create({ data: { ...data, receiptId: id } });
      await audit(tx, id, actor, { action: "line_added", lineItemId: created.id });
      await afterEdit(tx, locked, actor, ["lineItems"]);
      return created;
    });
  },

  async editLine(id: string, access: Access, lineItemId: number, rawLine: unknown) {
    const actor = await requireActor();
    const edit = parse(EditLineItemSchema, rawLine);
    const row = await loadForChange(id, access, actor);
    const stateMessage = "Line items can only be edited in ocr_queued, ocr_failed, validation_failed or submitter_review state";
    if (!EDITABLE.has(row.state)) throw new ServiceError(400, stateMessage);
    await writeAccess(row, access, actor, "edit line");

    return db.$transaction(async (tx) => {
      const locked = await lockForEdit(tx, row, EDITABLE, stateMessage);
      const li = await tx.receiptLineItem.findFirst({ where: { id: lineItemId, receiptId: id } });
      if (!li) throw new ServiceError(404, "Line item not found");

      const quantity = edit.quantity ?? li.quantity;
      const unitPriceCents = edit.unitPrice === undefined ? li.unitPriceCents : toCents(edit.unitPrice);
      const fields = [
        { field: "description", before: li.description, after: edit.description },
        { field: "partNumber", before: li.partNumber, after: edit.partNumber },
        { field: "manufacturer", before: li.manufacturer, after: edit.manufacturer },
        { field: "quantity", before: li.quantity, after: edit.quantity },
        { field: "unitPrice", before: centsToDollars(li.unitPriceCents), after: edit.unitPrice },
        { field: "isDelayed", before: li.isDelayed, after: edit.isDelayed },
      ];

      const edited = fields.filter((f) => f.after !== undefined && String(f.before) !== String(f.after));
      const totalPriceCents = edit.totalPrice === undefined ? lineTotalAfterEdit(li, { quantity, unitPriceCents }) : toCents(edit.totalPrice);
      if (totalPriceCents > MAX_CENTS) throw new ServiceError(400, LINE_COST_MESSAGE);
      if (totalPriceCents !== li.totalPriceCents) {
        edited.push({ field: "totalPrice", before: centsToDollars(li.totalPriceCents), after: centsToDollars(totalPriceCents) });
      }
      const updated = await tx.receiptLineItem.update({
        where: { id: lineItemId },
        data: {
          description: edit.description ?? li.description,
          partNumber: edit.partNumber === undefined ? li.partNumber : edit.partNumber || null,
          manufacturer: edit.manufacturer === undefined ? li.manufacturer : edit.manufacturer || null,
          quantity,
          unitPriceCents,
          totalPriceCents,
          isDelayed: edit.isDelayed ?? li.isDelayed,
        },
      });
      for (const f of edited) {
        await audit(tx, id, actor, {
          action: "field_edit",
          fieldChanged: f.field,
          valueBefore: f.before === null ? null : String(f.before),
          valueAfter: f.after === null ? null : String(f.after),
          lineItemId,
        });
      }
      if (edited.length > 0) await afterEdit(tx, locked, actor, ["lineItems"]);
      return updated;
    });
  },

  async deleteLine(id: string, access: Access, lineItemId: number): Promise<void> {
    const actor = await requireActor();
    const row = await loadForChange(id, access, actor);
    const stateMessage = "Can only delete lines in ocr_queued, ocr_failed, validation_failed or submitter_review state";
    if (!EDITABLE.has(row.state)) throw new ServiceError(400, stateMessage);
    await writeAccess(row, access, actor, "delete line");
    await db.$transaction(async (tx) => {
      const locked = await lockForEdit(tx, row, EDITABLE, stateMessage);
      const li = await tx.receiptLineItem.findFirst({ where: { id: lineItemId, receiptId: id } });
      if (!li) throw new ServiceError(404, "Line item not found");
      await audit(tx, id, actor, { action: "line_deleted", lineItemId });
      await tx.receiptLineItem.delete({ where: { id: lineItemId } });
      await afterEdit(tx, locked, actor, ["lineItems"]);
    });
  },

  /**
   * "Read it again" from `ocr_failed`. On a queued receipt it is finance's "Read this one": that one
   * receipt is read now, even with reading switched off, charged to its uploader's allowance.
   */
  async retryOcr(id: string, access: Access) {
    const actor = await requireActor();
    const row = await loadForChange(id, access, actor);
    await writeAccess(row, access, actor, "retry ocr");
    if (row.state === "ocr_queued" && access === "finance") {
      await audit(db, id, actor, { action: "ocr_read_one" });
      const uploader = await ports().reimbursees.byId(row.uploadedByUserId);
      void readInBackground(id, { id: row.uploadedByUserId, name: uploader?.name ?? null }, { despiteSwitch: true });
      return load(id, access, actor);
    }
    assertMove(row, "retryOcr");
    if (!(await ocrIsOn())) throw new ServiceError(503, OCR_OFF_NOTE);
    await step(row, "retryOcr", { detail: { validationNotes: null, ocrQueuedAt: new Date() } }, actor, "ocr_retry_started");
    const view = await load(id, access, actor);
    void readInBackground(id, actor);
    return view;
  },

  /**
   * The uploader withdraws their own receipt; anyone else who can see it is refused. The rest of
   * its duplicate group is re-checked.
   */
  async discard(id: string, access: Access) {
    const actor = await requireActor();
    const row = await loadForChange(id, access, actor);
    if (row.uploadedByUserId !== actor.id) await refuse(row, actor, "discard", "Only the person who uploaded a receipt can discard it");
    const members = await memberIds(row.orgId, id);
    await step(row, "discard", {}, actor, "discarded");
    await recheck(row.orgId, members, null);
    await afterLeaving(id, actor);
    return load(id, access, actor);
  },

  /**
   * Finance sign-off; no conflicted party can decide. On a receipt in another currency it takes the
   * dollar total, and a new or changed one sends a reimbursement back to be confirmed again.
   * Everything is decided from the receipt as it stands under its lock, and its figures there must
   * be the ones in `shown`, which the page showed.
   */
  async approveFinancial(id: string, rawInput: unknown = {}) {
    const actor = await requireActor();
    const { shown, usdTotal } = parse(ApproveInputSchema, rawInput);
    const row = await loadForChange(id, "finance", actor);
    const refusal = await db.$transaction(async (tx) => {
      const locked = await lockReceipt(tx, row);
      if (!locked) throw new ServiceError(404, "Receipt not found");
      const selfDecision = await selfDecisionRefusal(locked, actor);
      if (selfDecision) return selfDecision;
      // Moved out of finance review since the read: a 409, where a receipt never in it is a 400.
      if (row.state === "financial_review" && locked.state !== row.state) transitionError(new ReceiptStateConflictError(row.state, locked.state));
      assertMove(locked, "approveFinancial");
      await assertShown(locked, shown, "approve", tx);
      const usdTotalCents = await approvedDollarTotal(tx, locked, usdTotal);
      const reasons = await financialReviewReasons(locked, await getOrgSettings(locked.orgId, tx), tx);
      const now = new Date();
      const set = { core: recordFinanceReview("approved", locked, reasons, actor, null, now), detail: { approvedAt: now, usdTotalCents } };
      await step(locked, "approveFinancial", set, actor, "financial_approved", null, tx);
      if (usdTotalCents === locked.usdTotalCents) return null;
      await audit(tx, id, actor, {
        action: "usd_total_entered",
        fieldChanged: "usdTotalCents",
        valueBefore: locked.usdTotalCents === null ? null : String(locked.usdTotalCents),
        valueAfter: String(usdTotalCents),
      });
      if (locked.needsReimbursement) await voidConfirmation(tx, locked, actor, ["usdTotalCents"]);
      return null;
    });
    // Audited once the transaction is over, so the refusal's record is kept.
    if (refusal) await refuse(row, actor, "approve", refusal);
    await runFlowLogged(id, actor);
    return load(id, "finance", actor);
  },

  /**
   * Finance refuses an open receipt, with a reason. Rejecting a member of a duplicate group decides
   * for each member held in it, so a party to any of those is refused, and each one's log records it.
   */
  async rejectFinancial(id: string, reason: string) {
    const note = reason.trim();
    if (!note) throw new ServiceError(400, "A reason is required to reject a receipt");
    const actor = await requireActor();
    const row = await loadForChange(id, "finance", actor);
    await refuseSelfDecision(row, actor, "reject");
    const held = ((await computeGroup(row.orgId, id))?.members ?? []).filter((m) => m.id !== id && m.state === "duplicate_flagged").map((m) => m.id);
    const flaggedAgainst = held.length > 0 ? await receiptRepo.list({ orgId: row.orgId, id: { in: held } }) : [];
    for (const flagged of flaggedAgainst) await refuseSelfDecision(flagged, actor, "reject the suspected original");
    await db.$transaction(async (tx) => {
      await rejectAsFinance(row, note, actor, tx);
      for (const flagged of flaggedAgainst) await audit(tx, flagged.id, actor, { action: "suspected_original_rejected", valueAfter: row.id });
    });
    await sendOutcomeNotices([id]);
    await afterLeaving(id, actor);
    return load(id, "finance", actor);
  },

  /**
   * Not this one: the viewed receipt and one match are different purchases. A newcomer to
   * the group doesn't refuse it; the match having left the group, or the viewed receipt having
   * been decided, does (409). Answers with the fresh group.
   */
  async notThisOne(id: string, otherId: string): Promise<DuplicateGroup> {
    const actor = await requireActor();
    const row = await loadForChange(id, "finance", actor);
    const members = await memberIds(row.orgId, id);
    await refuseConflictedMember(row, [...new Set([...members, otherId])], actor, "not this one");
    await db.$transaction(async (tx) => {
      await lockReceipts(tx, row.orgId, [id, otherId]);
      const group = await computeGroup(row.orgId, id, tx);
      const viewed = group?.members.find((m) => m.id === id);
      if (!group || !viewed || ENDED.has(viewed.state)) throw new ServiceError(409, DECIDED_SINCE);
      if (otherId === id || !livePairIds(group.members).includes(otherId)) {
        throw new ServiceError(409, "That receipt is no longer a match here; the group changed after you opened it");
      }
      await decidePair(tx, row.orgId, id, otherId, "different", actor);
    });
    await recheck(row.orgId, [id, ...members], actor);
    return receiptService.duplicateGroup(id);
  },

  /**
   * Undo of Not this one: deletes that pair decision while the viewed receipt is still held.
   * Refused once the dismissal released the match from its own hold, since the match may have
   * finalized on it.
   */
  async undoNotThisOne(id: string, otherId: string): Promise<DuplicateGroup> {
    const actor = await requireActor();
    const row = await loadForChange(id, "finance", actor);
    if (row.state !== "duplicate_flagged") throw new ServiceError(409, "This receipt has moved on, so the decision stands");
    await refuseConflictedMember(row, [...new Set([...(await memberIds(row.orgId, id)), otherId])], actor, "undo not this one");
    await db.$transaction(async (tx) => {
      await lockReceipts(tx, row.orgId, [id, otherId]);
      const current = await tx.receiptDetail.findUnique({ where: { id }, select: { stage: true } });
      if (current?.stage !== "duplicate_flagged") throw new ServiceError(409, "This receipt has moved on, so the decision stands");
      const decision = await tx.receiptPairDecision.findFirst({ where: { ...pairOf(id, otherId), kind: "different" } });
      if (!decision) throw new ServiceError(409, "That match is not dismissed; the group changed after you opened it");
      const released = await tx.receiptAuditLog.findFirst({ where: { receiptId: otherId, action: "duplicate_cleared" satisfies ReceiptAuditAction, changedAt: { gte: decision.decidedAt } } });
      if (released) throw new ServiceError(409, "That match left its hold when it was dismissed, so the decision stands");
      await tx.receiptPairDecision.delete({ where: { id: decision.id } });
      await audit(tx, id, actor, { action: "duplicate_pair_undone", valueAfter: otherId });
      await audit(tx, otherId, actor, { action: "duplicate_pair_undone", valueAfter: id });
    });
    return receiptService.duplicateGroup(id);
  },

  /**
   * Different purchases: every pair of the group's live members, as shown on the panel,
   * is recorded as different purchases, and every held member re-runs the pipeline.
   */
  async differentPurchases(id: string, shownIds: string[]) {
    return decideGroup(id, shownIds, "different purchases", "Recorded as different purchases", async (tx, viewed, members, actor) => {
      const ids = livePairIds(members);
      const already = await tx.receiptPairDecision.findMany({
        where: { kind: "different", receiptId: { in: ids }, otherReceiptId: { in: ids } },
        select: { receiptId: true, otherReceiptId: true },
      });
      const done = new Set(already.map((p) => `${p.receiptId}:${p.otherReceiptId}`));
      for (const [i, a] of ids.entries()) {
        for (const b of ids.slice(i + 1)) {
          const pair = pairOf(a, b);
          if (!done.has(`${pair.receiptId}:${pair.otherReceiptId}`)) await decidePair(tx, viewed.orgId, a, b, "different", actor);
        }
      }
    });
  },

  /**
   * Keep this one: rejects every other open member as a copy of the viewed receipt, and
   * records each as a copy of it. A member already rejected keeps its state and is recorded as a
   * copy too, so the kept receipt leaves the hold. Beside a finalized member it is refused: that
   * copy is the one to keep, and this receipt is rejected instead.
   */
  async keepThisOne(id: string, shownIds: string[]) {
    return decideGroup(id, shownIds, "keep this one", "The other copies are rejected as copies of this one", async (tx, kept, members, actor) => {
      if (members.some((m) => m.id !== kept.id && m.state === "receipt_finalized")) {
        throw new ServiceError(409, "A finalized copy exists: reject this receipt as a copy of it instead");
      }
      const note = `Copy of ${describeKept(kept.id)}`;
      const open = members.filter((m) => m.id !== kept.id && !ENDED.has(m.state)).map((m) => m.id);
      for (const copy of await receiptRepo.list({ orgId: kept.orgId, id: { in: open } })) {
        await decidePair(tx, kept.orgId, kept.id, copy.id, "copy_of", actor, copy.id);
        await rejectAsFinance(copy, note, actor, tx);
      }
      for (const rejected of members.filter((m) => m.state === "rejected")) {
        await decidePair(tx, kept.orgId, kept.id, rejected.id, "copy_of", actor, rejected.id);
      }
    });
  },

  /** People matching the typed name, for naming the reimbursee on upload. Under two characters matches nobody. */
  async reimburseeOptions(rawQuery: string | null): Promise<ReimburseeOption[]> {
    await requireActor();
    const query = (rawQuery ?? "").trim().slice(0, 100);
    if (query.length < 2) return [];
    return ports().reimbursees.search(query, REIMBURSEE_SEARCH_LIMIT);
  },

  /** Adults on file whose whole name is `name`, to pick in place of adding a new person. */
  async reimburseesNamed(name: string): Promise<ReimburseeOption[]> {
    await requireActor();
    return (await ports().reimbursees.named(name)).filter((p) => p.isAdult).map((p) => ({ id: p.id, name: p.name }));
  },

  async resubmit(id: string, access: Access) {
    const actor = await requireActor();
    const row = await loadForChange(id, access, actor);
    await writeAccess(row, access, actor, "resubmit");
    await step(row, "resubmit", { detail: { validationNotes: null } }, actor, "resubmitted");
    await afterReading(id, actor);
    return load(id, access, actor);
  },

  /**
   * The uploader confirms the receipt as read, sending the figures shown to them. A reimbursement
   * for someone else is the reimbursee's to confirm.
   */
  async submitterConfirm(id: string, shown: unknown) {
    const actor = await requireActor();
    const row = await loadForChange(id, "submitter", actor);
    if (row.needsReimbursement && !row.reimbursementFor?.trim()) {
      throw new ServiceError(400, "reimbursementFor is required when needsReimbursement is set");
    }
    const missing = missingDetails(row);
    if (missing.length > 0) throw new ServiceError(400, `Fill in the ${listWords(missing)} before confirming this receipt`);
    if (reimburseeConfirms(row)) throw new ServiceError(403, "The person reimbursed confirms this receipt");
    assertMove(row, "confirmBySubmitter");
    await confirmShown(row, shown, { reviewedAt: new Date(), reviewedByUserId: actor.id, validationNotes: null }, actor);
    await runFlowLogged(id, actor);
    return toSubmitterView(await load(id, "submitter", actor));
  },

  /**
   * Reimbursements waiting for the caller's confirmation: as the person reimbursed, and, for a
   * Board member, those whose reimbursee has no account and that the caller is no party to. The
   * caller's own uploads are among them only when they cannot submit receipts; a submitter
   * confirms those on the receipt.
   */
  async listConfirmations() {
    const actor = await requireActor();
    const [mine, ownUploads] = await Promise.all([awaitingConfirmation(actor.id), actor.cannotSubmit ? ownUploadsInReview(actor.id) : []]);
    const orgId = await getOrgId();
    const sent = await receiptRepo.list({ orgId, id: { in: [...mine.sent.keys()] } });
    const views = [
      ...mine.inReview.filter(reimburseeConfirms).map((r) => confirmationView(r, false, [])),
      ...ownUploads.map((r) => confirmationView(r, false, [])),
      ...sent.map((r) => confirmationView({ ...r, reimburseePersonId: actor.id }, false, mine.sent.get(r.id) ?? [])),
    ];
    const onBehalf = await onBehalfConfirmations(actor);
    views.push(...onBehalf.rows.map((r) => confirmationView(r, true, onBehalf.changed.get(r.id) ?? [])));
    return Promise.all(views);
  },

  /**
   * The person reimbursed confirms the receipt as read, or a Board member does on behalf of a
   * reimbursee with no account, giving the reason. Before finance it moves the receipt on from
   * submitter review; once the expense exists it signs the lines still waiting there. `shown` holds
   * the figures the page showed.
   */
  async confirmAsReimbursee(id: string, shown: unknown, rawReason?: string | null) {
    const actor = await requireActor();
    const row = await receiptRepo.find(id, await getOrgId());
    if (!row || !row.needsReimbursement) throw new ServiceError(404, "Receipt not found");
    // Once the expense exists, its reimbursee is the one confirming: finance may have named them there.
    const onExpense = row.pushedAt ? (await awaitedConfirmations()).find((a) => a.receiptId === id) : undefined;
    const reimbursee = row.pushedAt ? onExpense?.reimburseePersonId : row.reimburseePersonId;
    if (reimbursee == null) throw new ServiceError(409, "This receipt is not waiting for a confirmation");
    const role = await confirmerRole({ uploadedByUserId: row.uploadedByUserId, reimburseePersonId: reimbursee }, actor);
    if (!role) throw new ServiceError(403, "Only the person reimbursed, or a Board member on behalf of someone with no account, confirms this receipt");
    const reason = role === "on_behalf" ? rawReason?.trim() || null : null;
    if (role === "on_behalf" && !reason) throw new ServiceError(400, "A Board member confirming on the reimbursee's behalf gives the reason");
    const onBehalf = reason ? `on behalf of ${reimbursee}: ${reason}` : null;

    if (onExpense) {
      // A sent receipt's figures are fixed, and its expense keeps the ones it was sent with.
      await assertShown(row, shown, "confirm");
      if (!(await ports().submitterConfirmations.confirm(id, onExpense.storedReimburseeId, actor, reason))) {
        throw new ServiceError(409, "This receipt is not waiting for a confirmation");
      }
      await audit(db, id, actor, { action: "submitter_reconfirmed", valueAfter: onBehalf });
    } else {
      if (row.state !== "submitter_review") throw new ServiceError(409, "This receipt is not waiting for a confirmation");
      const missing = missingDetails(row);
      if (missing.length > 0) throw new ServiceError(400, `Fill in the ${listWords(missing)} before confirming this receipt`);
      const detail = { reviewedAt: new Date(), reviewedByUserId: actor.id, reviewedOnBehalfReason: reason, validationNotes: null };
      await confirmShown(row, shown, detail, actor, onBehalf);
      await runFlowLogged(id, actor);
    }
    const after = (await receiptRepo.find(id, row.orgId))!;
    return confirmationView({ ...after, reimburseePersonId: reimbursee }, role === "on_behalf", []);
  },

  async submitterDiscard(id: string) {
    const actor = await requireActor();
    const row = await loadForChange(id, "submitter", actor);
    const members = await memberIds(row.orgId, id);
    await step(row, "discardBySubmitter", {}, actor, "discarded");
    await sendDonorSync(id, actor);
    await recheck(row.orgId, members, null);
    return toSubmitterView(await load(id, "submitter", actor));
  },

  /** "I paid for this myself": ticking it names the uploader as reimbursee. */
  async setReimbursement(id: string, rawInput: unknown) {
    const actor = await requireActor();
    const { needsReimbursement } = parse(z.object({ needsReimbursement: z.boolean() }).strict(), rawInput);
    const row = await loadForChange(id, "submitter", actor);
    const stateMessage = "Receipt is not in submitter_review state";
    if (row.state !== "submitter_review") throw new ServiceError(400, stateMessage);
    if (needsReimbursement && !actor.isAdult) throw new ServiceError(400, "Reimbursement is not available for this account");

    await db.$transaction(async (tx) => {
      const locked = await lockForEdit(tx, row, IN_SUBMITTER_REVIEW, stateMessage);
      if (needsReimbursement && locked.isInKind) throw new ServiceError(400, "An in-kind receipt cannot be reimbursed");
      await tx.receipt.update({
        where: { id },
        data: needsReimbursement
          ? { needsReimbursement, reimbursementFor: actor.name ?? `${actor.firstName} ${actor.lastName}`, reimburseePersonId: actor.id }
          : { needsReimbursement, reimbursementFor: null, reimburseePersonId: null },
      });
      await audit(tx, id, actor, {
        action: "reimbursement_updated",
        fieldChanged: "needsReimbursement",
        valueBefore: String(locked.needsReimbursement),
        valueAfter: String(needsReimbursement),
      });
      // reimbursementFor is only this person's display name, so the id records the change.
      const reimburseePersonId = needsReimbursement ? actor.id : null;
      if (locked.reimburseePersonId !== reimburseePersonId) {
        await audit(tx, id, actor, {
          action: "reimbursement_updated",
          fieldChanged: "reimburseePersonId",
          valueBefore: locked.reimburseePersonId === null ? null : String(locked.reimburseePersonId),
          valueAfter: reimburseePersonId === null ? null : String(reimburseePersonId),
        });
      }
    });
    return toSubmitterView(await load(id, "submitter", actor));
  },

  /** Set or clear the in-kind mark and its donor, then tell donations (X13). */
  async setInKind(id: string, rawInput: unknown, checkDonor?: DonorCheck) {
    const actor = await requireActor();
    const input = parse(InKindInputSchema, rawInput);
    const row = await loadForChange(id, "submitter", actor);
    if (!EDITABLE.has(row.state)) throw new ServiceError(400, EDIT_STATE_MESSAGE);
    await checkTypedDonor(input, checkDonor);

    const donor = input.isInKind && input.donor
      ? donorNames(input.donor, actor)
      : { donorFirstName: null, donorLastName: null, donorCompanyName: null, donorEmail: null, donorNoEmail: false };
    const updated = await db.$transaction(async (tx) => {
      const locked = await lockForEdit(tx, row, EDITABLE, EDIT_STATE_MESSAGE);
      if (input.isInKind && locked.needsReimbursement) throw new ServiceError(400, "An in-kind receipt cannot be reimbursed");
      if (input.isInKind && locked.qbTxnId) throw new ServiceError(400, "This receipt is already in QuickBooks, so it can't be marked as a donation");
      if (!input.isInKind && locked.donorSync === "none") return false;
      const before = { ...locked, ...(await tx.receipt.findUniqueOrThrow({ where: { id }, select: { donorEmail: true, donorNoEmail: true } })) };
      if (before.isInKind && before.donorNoEmail && input.isInKind && !donor.donorNoEmail) {
        throw new ServiceError(400, `"${NO_DONOR_EMAIL_LABEL}" is final once set`);
      }
      await tx.receipt.update({ where: { id }, data: { isInKind: input.isInKind, donorSync: "pending", donorSyncSeq: { increment: 1 }, ...donor } });
      await audit(tx, id, actor, {
        action: "in_kind_updated",
        fieldChanged: "isInKind",
        valueBefore: String(locked.isInKind),
        valueAfter: String(input.isInKind),
      });
      if (locked.isInKind && input.isInKind) {
        for (const field of DONOR_FIELDS) {
          if (before[field] === donor[field]) continue;
          await audit(tx, id, actor, { action: "in_kind_updated", fieldChanged: field, valueBefore: auditValue(before[field]), valueAfter: auditValue(donor[field]) });
        }
      }
      return true;
    });
    if (updated) await sendDonorSync(id, actor);
    return toSubmitterView(await load(id, "submitter", actor));
  },

  async restartFlow(id: string) {
    const actor = await requireActor();
    const row = await loadForChange(id, "finance", actor);
    await refuseSelfDecision(row, actor, "restart flow");
    if (!runPipeline.from.includes(row.state)) transitionError(new ReceiptMoveRefusedError(row.state, runPipeline.name));
    await audit(db, id, actor, { action: "flow_restarted" });
    await runFullFlow(id, actor);
    return load(id, "finance", actor);
  },

  /** Manual S1 re-send of one finalized receipt. */
  async push(id: string): Promise<{ pushed: boolean }> {
    const actor = await requireActor();
    const row = await load(id, "finance", actor);
    if (row.state !== "receipt_finalized") throw new ServiceError(400, "Receipt is not finalized");
    return { pushed: await pushReceipt(id, actor) };
  },

  // ── Reads ──────────────────────────────────────────────────────────────────

  /** The receipt's duplicate group. Org-wide: the host route admits finance only. */
  async duplicateGroup(id: string): Promise<DuplicateGroup> {
    await requireActor();
    const group = await computeGroup(await getOrgId(), id);
    if (!group) throw new ServiceError(404, "Receipt not found");
    return readableGroup(await getOrgId(), group);
  },

  /** One row per group waiting on finance, for Finance review's Duplicates tab. */
  async duplicateQueue() {
    await requireActor();
    const groups = await waitingGroups(await getOrgId());
    return groups.map(({ held, heldAt, members }) => ({
      id: held.id,
      retailer: held.retailer,
      receiptDate: held.receiptDate,
      currency: held.currency,
      receiptTotalCents: held.receiptTotalCents,
      memberCount: members.length,
      includesRejected: members.some((m) => m.state === "rejected"),
      oldestHeldAt: heldAt,
    }));
  },

  async get(id: string, access: Access) {
    const actor = await requireActor();
    const row = await loadToView(id, access, actor);
    const lineItems = await receiptRepo.listLineItems(id);
    const reasons = row.state === "financial_review" ? await financialReviewReasons(row, await getOrgSettings(row.orgId)) : [];
    const receipt = access === "finance" ? { ...row, ...(await failureOf(id)), rejectionUnacknowledged: rejectionUnacknowledged(row) } : toSubmitterView(row);
    const purchaseOutcome = outcomeOf(row, await purchaseOutcomes([row]));
    const duplicateNotice = row.uploadedByUserId === actor.id ? await ownCopyNotice(row, actor) : null;
    const copyOf = access === "finance" ? (await copiesOf(row.orgId, [row])).get(row.id) : undefined;
    return { ...receipt, ...copyOf, lineItems, financialReviewReasons: reasons, purchaseOutcome, duplicateNotice };
  },

  /**
   * The stored bytes for the file route, with the owner columns its scope check reads. Every
   * read is audited; the audit holds no bytes.
   */
  async getFile(id: string, access: Access): Promise<{ fileBlob: Uint8Array; mimeType: string; uploadedByUserId: number; reimburseePersonId: number | null }> {
    const actor = await requireActor();
    const row = await loadToView(id, access, actor);
    const file = await db.receipt.findUniqueOrThrow({ where: { id }, select: { fileKey: true, mimeType: true } });
    // A file retention deleted is expected to be gone, so it answers 404 without logging an error.
    const retired = !file.fileKey && (await db.receiptAuditLog.count({ where: { receiptId: id, action: RETENTION_FILE_DELETED } })) > 0;
    const fileBlob = retired ? null : await readStoredFile(file.fileKey);
    if (!fileBlob) throw new ServiceError(404, "Receipt file not found");
    await audit(db, id, actor, { action: "file_viewed" });
    return { fileBlob, mimeType: file.mimeType, uploadedByUserId: row.uploadedByUserId, reimburseePersonId: row.reimburseePersonId };
  },

  /**
   * "My receipts": the caller's own receipts, each owed one with its QuickBooks paid status, or
   * `statusUnavailable` when that status cannot be read. Complete = discarded, rejected and
   * acknowledged, or finalized and either not owed or shown paid.
   */
  async listMine(opts: { hideCompleted?: boolean } = {}) {
    const actor = await requireActor();
    const rows = await receiptRepo.list({ orgId: await getOrgId(), uploadedByUserId: { in: await ports().personIds.storedIdsOf(actor.id) } });
    const owed = rows.filter((r) => r.needsReimbursement).map((r) => ({ receiptId: r.id, qbEntity: r.qbEntity, qbTxnId: r.qbTxnId }));
    const [paid, outcomes] = await Promise.all([owed.length ? paidStatus(owed) : new Map<string, PaidStatus>(), purchaseOutcomes(rows)]);

    const list = rows.map((r) => {
      const paidOn = r.needsReimbursement ? (paid?.get(r.id)?.paidOn ?? null) : null;
      const complete =
        r.state === "discarded" ||
        (r.state === "rejected" && !rejectionUnacknowledged(r)) ||
        (r.state === "receipt_finalized" && (!r.needsReimbursement || paidOn !== null));
      const reimbursement = r.needsReimbursement ? (paid && !paid.get(r.id)?.statusUnavailable ? { paidOn } : { paidOn, statusUnavailable: true }) : null;
      return { ...toSubmitterView(r), reimbursement, complete, purchaseOutcome: outcomeOf(r, outcomes) };
    });
    return opts.hideCompleted ? list.filter((r) => !r.complete) : list;
  },

  /**
   * Reimbursements naming the caller that someone else uploaded, at every stage, to read only:
   * a finalized one with its purchase outcome, a rejected one with finance's reason. No uploader,
   * donor or file field.
   */
  async listReimbursedToMe() {
    const actor = await requireActor();
    const ids = await ports().personIds.storedIdsOf(actor.id);
    const rows = await receiptRepo.list({
      orgId: await getOrgId(),
      needsReimbursement: true,
      reimburseePersonId: { in: ids },
      uploadedByUserId: { notIn: ids },
    });
    const owed = rows.map((r) => ({ receiptId: r.id, qbEntity: r.qbEntity, qbTxnId: r.qbTxnId }));
    const [paid, outcomes] = await Promise.all([owed.length ? paidStatus(owed) : new Map<string, PaidStatus>(), purchaseOutcomes(rows)]);
    return rows.map((r) => ({
      id: r.id,
      reimburseePersonId: actor.id,
      state: r.state,
      retailer: r.retailer,
      receiptDate: r.receiptDate,
      currency: r.currency,
      receiptTotalCents: r.receiptTotalCents,
      usdTotalCents: r.usdTotalCents,
      rejectionReason: r.state === "rejected" ? r.validationNotes : null,
      reimbursement: paid && !paid.get(r.id)?.statusUnavailable ? { paidOn: paid.get(r.id)?.paidOn ?? null } : { paidOn: null, statusUnavailable: true },
      purchaseOutcome: outcomeOf(r, outcomes),
    }));
  },

  async listForOrg() {
    await requireActor();
    return receiptRepo.list({ orgId: await getOrgId() });
  },

  /**
   * The org's receipts narrowed by `filter`; an unknown state matches no rows. A finalized
   * receipt stuck undelivered carries when it became stuck.
   */
  async list(filter: ReceiptListFilter) {
    await requireActor();
    const orgId = await getOrgId();
    const rows = await receiptRepo.list(listFilterWhere(orgId, filter), filter.paging);
    const undelivered = rows.filter((r) => r.state === "receipt_finalized" && !r.pushedAt).map((r) => r.id);
    const [failed, copies] = await Promise.all([firstFailures(undelivered), copiesOf(orgId, rows)]);
    return rows.map((r) => ({ ...r, ...failed.get(r.id), ...copies.get(r.id) }));
  },

  /**
   * How many of the org's receipts each review queue holds, for the review screen's tabs. Duplicates
   * count once per waiting group. For a FINANCE viewer, `actionableByState` holds the queues that
   * wait on FINANCE without the receipts the viewer is conflicted on, matching the nav pill.
   */
  async queueCounts(
    financeViewerId: number | null,
  ): Promise<{ byState: Record<string, number>; actionableByState?: Record<string, number>; notPushed: number; failedPushes: number }> {
    await requireActor();
    const orgId = await getOrgId();
    const [groups, notPushed, failedPushes, finance] = await Promise.all([
      db.receiptDetail.groupBy({ by: ["stage"], where: { orgId }, _count: { _all: true } }),
      db.receipt.count({ where: { orgId, pushedAt: null, details: { stage: "receipt_finalized" } } }),
      db.receipt.count({ where: { orgId, ...stuckUndelivered() } }),
      financeViewerId === null ? null : receiptService.countAwaitingFinance(financeViewerId),
    ]);
    const byState: Record<string, number> = Object.fromEntries(groups.map((g) => [g.stage, g._count._all]));
    if (byState.duplicate_flagged) byState.duplicate_flagged = (await waitingGroups(orgId)).length;
    return {
      byState,
      ...(finance ? { actionableByState: finance.byState } : {}),
      notPushed,
      failedPushes,
    };
  },

  /**
   * How many of the org's receipts wait on this FINANCE viewer, for the host's nav pill and the
   * review queues. Duplicates count once per group, and a group with any member the viewer is
   * conflicted on is left out. The total also holds finalized receipts stuck undelivered,
   * which have no queue state of their own. A receipt the viewer is conflicted on is left out.
   */
  async countAwaitingFinance(viewerId: number): Promise<FinanceCounts> {
    const orgId = await getOrgId();
    const [queued, failedPushes, household] = await Promise.all([
      receiptRepo.listParties({ orgId, details: { stage: { in: [...FINANCE_ACTION_STATES] } } }),
      receiptRepo.listParties({ orgId, ...stuckUndelivered() }),
      ports().households.householdOf([viewerId]),
    ]);
    const conflicted = new Set([viewerId, ...household]);
    const isParty = (r: { uploadedByUserId: number; reimburseePersonId: number | null }) =>
      conflicted.has(r.uploadedByUserId) || (r.reimburseePersonId != null && conflicted.has(r.reimburseePersonId));
    const rows = [...queued.filter((r) => r.state !== "duplicate_flagged"), ...failedPushes];
    const byState: Record<string, number> = Object.fromEntries(FINANCE_ACTION_STATES.map((s) => [s, 0]));
    let total = 0;
    rows.forEach((r) => {
      if (isParty(r)) return;
      if (r.state in byState) byState[r.state] += 1;
      total += 1;
    });
    if (queued.some((r) => r.state === "duplicate_flagged")) {
      for (const { members } of await waitingGroups(orgId)) {
        const parties = await receiptRepo.listParties({ orgId, id: { in: members.map((m) => m.id) } });
        if (parties.some(isParty)) continue;
        byState.duplicate_flagged += 1;
        total += 1;
      }
    }
    return { total, byState };
  },

  async listNeedsAttention(access: Access) {
    const actor = await requireActor();
    const orgId = await getOrgId();
    const rows = await receiptRepo.list({
      orgId,
      ...(access === "submitter" ? { uploadedByUserId: { in: await ports().personIds.storedIdsOf(actor.id) } } : {}),
      details: { stage: { in: NEEDS_ATTENTION } },
    });
    if (access !== "finance") return rows.map(toSubmitterView);
    const stopped = await receiptRepo.list({ orgId, ...stuckUndelivered() });
    const [failed, conflicted] = await Promise.all([firstFailures(stopped.map((r) => r.id)), conflictsOf(stopped, actor.id)]);
    return [...rows, ...stopped.flatMap((r) => (conflicted(r) ? [] : [{ ...r, ...failed.get(r.id) }]))];
  },

  /**
   * How many of this person's receipts wait on them, for the host's nav pill: those in a state that
   * waits on the uploader, less a reimbursement for someone else, which its reimbursee confirms,
   * plus each rejected one they have not yet acknowledged.
   */
  async countAwaitingSubmitter(personId: number): Promise<number> {
    const ids = await ports().personIds.storedIdsOf(personId);
    return receiptRepo.count({
      orgId: await getOrgId(),
      uploadedByUserId: { in: ids },
      OR: [
        {
          details: { stage: { in: [...SUBMITTER_ACTION_STATES] } },
          NOT: { needsReimbursement: true, reimburseePersonId: { notIn: ids }, details: { stage: "submitter_review" } },
        },
        { details: { stage: "rejected", rejectionAcknowledgedAt: null } },
      ],
    });
  },

  /** The uploader acknowledges finance's rejection of their receipt, which leaves their pill. A repeat does nothing. */
  async acknowledgeRejection(id: string) {
    const actor = await requireActor();
    const row = await load(id, "submitter", actor);
    if (row.state !== "rejected") throw new ServiceError(400, "Only a rejected receipt is acknowledged");
    if (row.rejectionAcknowledgedAt === null) {
      await db.$transaction(async (tx) => {
        const acknowledged = await tx.receiptDetail.updateMany({ where: { id, rejectionAcknowledgedAt: null }, data: { rejectionAcknowledgedAt: new Date() } });
        if (acknowledged.count > 0) await audit(tx, id, actor, { action: "rejection_acknowledged" });
      });
    }
    return toSubmitterView(await load(id, "submitter", actor));
  },

  /**
   * Turn the receipt's image for everyone who views it. A display setting: it leaves the receipt's
   * details and state alone, so it is allowed in any state, even after delivery.
   */
  async setRotation(id: string, rawInput: unknown, access: Access): Promise<{ id: string; rotation: number }> {
    const actor = await requireActor();
    const { rotation } = parse(RotationInputSchema, rawInput);
    const row = await loadToView(id, access, actor);
    if (row.rotation !== rotation) {
      await db.$transaction(async (tx) => {
        await tx.receipt.update({ where: { id }, data: { rotation } });
        await audit(tx, id, actor, { action: "file_rotated", fieldChanged: "rotation", valueBefore: String(row.rotation), valueAfter: String(rotation) });
      });
    }
    return { id, rotation };
  },

  /**
   * How many reimbursements wait for this person's confirmation, for the host's nav pill: as the
   * person reimbursed, and, for a Board member, those only the Board can confirm, for a reimbursee
   * with no account. `cannotSubmit` adds their own uploads, as `listConfirmations` does.
   */
  async countToConfirm(personId: number, isBoardMember = false, cannotSubmit = false): Promise<number> {
    const [inReview, ownUploads, sent, onBehalf] = await Promise.all([
      inReviewFor(personId).then((where) => receiptRepo.count(where)),
      cannotSubmit ? ownUploadsInReview(personId) : [],
      sentFor(personId),
      onBehalfConfirmations({ id: personId, name: null, firstName: "", lastName: "", isAdult: true, isBoardMember }),
    ]);
    return inReview + ownUploads.length + sent.size + onBehalf.rows.length;
  },

  async listAuditLogs(id: string) {
    const actor = await requireActor();
    await load(id, "finance", actor);
    return receiptRepo.listAuditLogs(id);
  },
};
