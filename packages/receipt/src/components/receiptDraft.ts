/**
 * Unsaved edits to a receipt on its detail page, and the writes that save them. Amounts are kept
 * as the dollar strings a person typed; the routes take dollars as numbers.
 */
import type { z } from "zod";
import { asCurrencyCode, centsToDecimalString, centsToDollars, type CurrencyCode, dollarsToCents } from "@checkin/money";
import { disagreementText, lineTotalAfterEdit, receiptMath, type ReceiptMath, type StoredLine } from "../lib/lineMath";
import { CURRENCY_CODE, DEFAULT_CURRENCY, MAX_LINE_QUANTITY } from "@checkin/receipt-types";
import {
  AddLineItemSchema,
  EditLineItemSchema,
  EditReceiptSchema,
  LINE_COST_MESSAGE,
  MAX_CENTS,
  MAX_LINE_ITEMS,
} from "../lib/schemas";
import { MAX_LINE_DESCRIPTION, MAX_LINE_LABEL, MAX_RETAILER, textError } from "../lib/textLimits";

/** A text box's over-limit message. Only edited text is judged, trimmed, as a save sends it. */
export const editError = (value: string, saved: string, max: number) => (value === saved ? undefined : textError(value.trim(), max));

export interface ServerLine {
  id: number;
  lineNumber: number;
  description: string;
  partNumber?: string | null;
  manufacturer?: string | null;
  quantity: number;
  unitPriceCents: number;
  totalPriceCents: number;
  isDelayed: boolean;
}

export interface ServerReceipt {
  retailer: string | null;
  receiptDate: string | null;
  /** Checked when a receipt is saved; nothing checks the stored code again before it gets here. */
  currency?: CurrencyCode;
  receiptTotalCents: number | null;
  taxCents: number | null;
  shippingCents: number | null;
  tipCents: number | null;
  /** Absent until the receipt views carry it. */
  feeCents?: number | null;
  discountCents: number | null;
  lineItems: ServerLine[];
}

export interface DraftLine {
  description: string;
  partNumber: string;
  manufacturer: string;
  quantity: string;
  unitPrice: string;
  /** The line total as typed; blank, or a saved line's stored total, leaves it to quantity × unit price. */
  total: string;
  isDelayed: boolean;
}

export interface Header {
  retailer: string;
  receiptDate: string;
  currency: string;
  shipping: string;
  tax: string;
  tip: string;
  fee: string;
  discount: string;
  receiptTotal: string;
}

export interface AddedLine extends DraftLine {
  key: number;
}

export interface Draft {
  header: Partial<Header>;
  lines: Record<number, Partial<DraftLine>>;
  added: AddedLine[];
  removed: number[];
}

export interface SaveOp {
  path: string;
  method: "PATCH" | "POST" | "DELETE";
  body?: Record<string, unknown>;
  /** The added line this write creates. */
  addedKey?: number;
}

export const EMPTY_DRAFT: Draft = { header: {}, lines: {}, added: [], removed: [] };
export const EMPTY_LINE: DraftLine = { description: "", partNumber: "", manufacturer: "", quantity: "1", unitPrice: "0.00", total: "", isDelayed: false };

export const toDollars = (cents: number | null | undefined) => centsToDecimalString(cents ?? 0);

/** A typed dollar amount in cents; null unless it is a non-negative number. */
export function parseCents(value: string): number | null {
  const v = value.trim().replace(/^\$/, "");
  if (!/^(\d+\.?\d*|\.\d+)$/.test(v)) return null;
  return dollarsToCents(v);
}

/** A typed quantity; null unless it is a positive number. */
export function parseQuantity(value: string): number | null {
  const n = Number(value.trim());
  return value.trim() !== "" && Number.isFinite(n) && n > 0 ? n : null;
}

export function lineFromServer(l: ServerLine): DraftLine {
  return {
    description: l.description,
    partNumber: l.partNumber ?? "",
    manufacturer: l.manufacturer ?? "",
    quantity: String(l.quantity),
    unitPrice: toDollars(l.unitPriceCents),
    total: toDollars(l.totalPriceCents),
    isDelayed: l.isDelayed,
  };
}

export function headerFromServer(r: ServerReceipt): Header {
  return {
    // Trimmed, so a stored value of only spaces shows as the blank it is and the save asks for it.
    retailer: (r.retailer ?? "").trim(),
    receiptDate: (r.receiptDate ?? "").trim(),
    currency: r.currency ?? DEFAULT_CURRENCY,
    shipping: toDollars(r.shippingCents),
    tax: toDollars(r.taxCents),
    tip: toDollars(r.tipCents),
    fee: toDollars(r.feeCents),
    discount: toDollars(r.discountCents),
    // A total OCR could not read stays blank, so the submitter types it rather than keeping $0.00.
    receiptTotal: r.receiptTotalCents === null ? "" : toDollars(r.receiptTotalCents),
  };
}

/** The draft's currency for showing amounts; a code still being typed shows them in the saved one. */
export function draftCurrency(r: ServerReceipt, draft: Draft): CurrencyCode {
  const typed = draftHeader(r, draft).currency;
  return CURRENCY_CODE.test(typed) ? asCurrencyCode(typed) : (r.currency ?? DEFAULT_CURRENCY);
}

/** The receipt's lines as the draft shows them: kept server lines with edits applied, then added lines. */
export function draftLines(r: ServerReceipt, draft: Draft): DraftLine[] {
  const kept = r.lineItems.filter((l) => !draft.removed.includes(l.id)).map((l) => ({ ...lineFromServer(l), ...draft.lines[l.id] }));
  return [...kept, ...draft.added];
}

export function draftHeader(r: ServerReceipt, draft: Draft): Header {
  return { ...headerFromServer(r), ...draft.header };
}

/**
 * Whether a person typed this line's total: a saved line's draft edits hold one, or an added line
 * has one. A blank field leaves the total to the stored or calculated one.
 */
export function totalTyped(total: string | undefined): boolean {
  return Boolean(total?.trim());
}

/** A draft line as the server would store it; null while its quantity, unit price or typed total is unreadable. */
function storedLine(line: DraftLine, typed: boolean, saved?: ServerLine): StoredLine | null {
  const quantity = parseQuantity(line.quantity);
  const unitPriceCents = parseCents(line.unitPrice);
  if (quantity === null || unitPriceCents === null) return null;
  const after = { quantity, unitPriceCents };
  if (typed) {
    const typed = parseCents(line.total);
    return typed === null ? null : { ...after, totalPriceCents: typed };
  }
  return { ...after, totalPriceCents: saved ? lineTotalAfterEdit(saved, after) : Math.round(quantity * unitPriceCents) };
}

/** The receipt as saving the draft would leave it: the figures the screen shows. Read only once `draftProblem` finds none. */
export function draftedReceipt<R extends ServerReceipt & { usdTotalCents?: number | null }>(r: R, draft: Draft) {
  const { header } = draft;
  const amount = (typed: string | undefined, saved: number | null | undefined) => (typed === undefined ? saved : parseCents(typed));
  const drafted = (line: DraftLine, typed: boolean, saved?: ServerLine) => {
    const stored = storedLine(line, typed, saved);
    return stored ? [{ ...stored, description: line.description }] : [];
  };
  const kept = r.lineItems.filter((l) => !draft.removed.includes(l.id));
  // The server clears finance's dollar total when a printed figure or a line changes.
  const clearsDollars = planSave(r, draft).some((op) => op.path !== "" || Object.keys(op.body ?? {}).some((f) => f !== "retailer" && f !== "receiptDate"));
  return {
    receiptDate: header.receiptDate ?? r.receiptDate,
    currency: header.currency?.trim() ?? r.currency,
    shippingCents: amount(header.shipping, r.shippingCents),
    taxCents: amount(header.tax, r.taxCents),
    tipCents: amount(header.tip, r.tipCents),
    feeCents: amount(header.fee, r.feeCents),
    discountCents: amount(header.discount, r.discountCents),
    receiptTotalCents: amount(header.receiptTotal, r.receiptTotalCents) ?? null,
    usdTotalCents: clearsDollars ? null : r.usdTotalCents,
    lineItems: [
      ...kept.flatMap((l) => {
        const edits = draft.lines[l.id];
        return edits ? drafted({ ...lineFromServer(l), ...edits }, totalTyped(edits.total), l) : [l];
      }),
      ...draft.added.flatMap((a) => drafted(a, totalTyped(a.total))),
    ],
  };
}

export interface Balance {
  /** Each line's total as the server would store it, kept lines then added ones. */
  lineTotalsCents: (number | null)[];
  subtotalCents: number | null;
  /** Lines + shipping + tax + tip + fee − discount. */
  calculatedCents: number | null;
  /** Calculated minus the receipt total. */
  differenceCents: number | null;
  /** The server's math check; null while any amount is unreadable. */
  math: ReceiptMath | null;
  /** Each line whose total no rounding of quantity × unit price explains, as a sentence. */
  disagreements: string[];
}

const sumOrNull = (values: (number | null)[]) => (values.some((v) => v === null) ? null : (values as number[]).reduce((a, b) => a + b, 0));

/** The receipt's figures as the draft would save them. */
export function draftBalance(r: ServerReceipt, draft: Draft): Balance {
  const kept = r.lineItems.filter((l) => !draft.removed.includes(l.id)).map((l) => storedLine({ ...lineFromServer(l), ...draft.lines[l.id] }, totalTyped(draft.lines[l.id]?.total), l));
  const lines = [...kept, ...draft.added.map((a) => storedLine(a, totalTyped(a.total)))];
  const header = draftHeader(r, draft);
  const [shipping, tax, tip, fee, discount, total] = [header.shipping, header.tax, header.tip, header.fee, header.discount, header.receiptTotal].map(parseCents);
  const lineTotalsCents = lines.map((l) => l?.totalPriceCents ?? null);
  const subtotalCents = sumOrNull(lineTotalsCents);
  const calculatedCents = subtotalCents === null || shipping === null || tax === null || tip === null || fee === null || discount === null ? null : subtotalCents + shipping + tax + tip + fee - discount;
  const differenceCents = calculatedCents === null || total === null ? null : calculatedCents - total;
  const readable = differenceCents === null ? null : (lines as StoredLine[]);
  const math = readable && total !== null ? receiptMath(readable, { shippingCents: shipping ?? 0, taxCents: tax ?? 0, tipCents: tip ?? 0, feeCents: fee ?? 0, discountCents: discount ?? 0 }, total) : null;
  const disagreements = readable && math ? math.disagreeing.map((i) => disagreementText(readable[i], i, draftCurrency(r, draft))) : [];
  return { lineTotalsCents, subtotalCents, calculatedCents, differenceCents, math, disagreements };
}

/** The server's math check on the receipt as the draft would save it. */
export function draftMath(r: ServerReceipt, draft: Draft): ReceiptMath | null {
  return draftBalance(r, draft).math;
}

/**
 * Whether one more line fits under the server's cap. Lines are added before removals are saved,
 * so the saved lines count in full until then.
 */
export function canAddLine(r: ServerReceipt, draft: Draft): boolean {
  return r.lineItems.length + draft.added.length < MAX_LINE_ITEMS;
}

const HEADER_AMOUNTS: Record<string, string> = { shipping: "Shipping", tax: "Tax", tip: "Tip", fee: "Fee", discount: "Discount", receiptTotal: "Receipt total" };
const LINE_AMOUNTS: Record<string, string> = { unitPrice: "unit price", totalPrice: "total" };
const MAX_AMOUNT = centsToDollars(MAX_CENTS).toLocaleString("en-US", { minimumFractionDigits: 2 });

/** A schema's refusal of a receipt field, naming the field as the editor labels it. */
function headerRefusal(issue: z.core.$ZodIssue): string {
  const field = String(issue.path[0]);
  if (HEADER_AMOUNTS[field]) return `${HEADER_AMOUNTS[field]} can be at most ${MAX_AMOUNT}.`;
  if (field === "receiptDate") return "The date must be a real date, like 2026-10-01.";
  if (field === "retailer" && issue.code === "too_big") return `The retailer holds at most ${issue.maximum} characters.`;
  return "One of the receipt's details can't be saved as typed.";
}

/** A schema's refusal of a line field. `line` is the editor's name for the line, like "Line 2". */
function lineRefusal(issue: z.core.$ZodIssue, line: string): string {
  if (issue.message === LINE_COST_MESSAGE) return `${line}: ${LINE_COST_MESSAGE}.`;
  const amount = LINE_AMOUNTS[String(issue.path[0])];
  return amount ? `${line} ${amount} can be at most ${MAX_AMOUNT}.` : `${line} has a detail that can't be saved as typed.`;
}

/** The first of the draft's writes its route would refuse, in words; null when the routes accept them all. */
function writeProblem(r: ServerReceipt, draft: Draft): string | null {
  const keptPaths = r.lineItems.filter((l) => !draft.removed.includes(l.id)).map((l) => `/line-items/${l.id}`);
  const totals = draftBalance(r, draft).lineTotalsCents;
  for (const op of planSave(r, draft)) {
    if (op.method === "DELETE") continue;
    if (op.path === "") {
      const parsed = EditReceiptSchema.safeParse(op.body);
      if (!parsed.success) return headerRefusal(parsed.error.issues[0]);
      continue;
    }
    const isAdded = op.addedKey !== undefined;
    const position = isAdded ? keptPaths.length + draft.added.findIndex((a) => a.key === op.addedKey) : keptPaths.indexOf(op.path);
    const line = `Line ${position + 1}`;
    const parsed = (isAdded ? AddLineItemSchema : EditLineItemSchema).safeParse(op.body);
    if (!parsed.success) return lineRefusal(parsed.error.issues[0], line);
    // An edit may send only the quantity or the unit price, so the server checks the total it would store.
    if ((totals[position] ?? 0) > MAX_CENTS) return `${line}: ${LINE_COST_MESSAGE}.`;
  }
  return null;
}

/** Whether saving the draft would send text over its limit. */
export function draftTooLong(r: ServerReceipt, draft: Draft): boolean {
  const limits = { retailer: MAX_RETAILER, description: MAX_LINE_DESCRIPTION, partNumber: MAX_LINE_LABEL, manufacturer: MAX_LINE_LABEL };
  return planSave(r, draft).some((op) => Object.entries(limits).some(([field, max]) => textError(String(op.body?.[field] ?? ""), max)));
}

/** Why the draft cannot be saved, or null when it can. */
export function draftProblem(r: ServerReceipt, draft: Draft): string | null {
  const header = draftHeader(r, draft);
  const lines = draftLines(r, draft);
  if (!header.retailer.trim()) return "The retailer is required.";
  if (!header.receiptDate.trim()) return "The date is required.";
  if (!CURRENCY_CODE.test(header.currency)) return "The currency must be a 3-letter code, like USD.";
  if ([header.shipping, header.tax, header.tip, header.fee, header.discount, header.receiptTotal].some((v) => parseCents(v) === null)) {
    return "Shipping, tax, tip, fee, discount and total must be dollar amounts.";
  }
  if (lines.length === 0) return "A receipt keeps at least one line.";
  if (r.lineItems.length + draft.added.length > MAX_LINE_ITEMS) return `A receipt holds at most ${MAX_LINE_ITEMS} lines; save the removals first.`;
  if (lines.some((l) => !l.description.trim())) return "Every line needs a description.";
  if (lines.some((l) => l.description.trim().length > MAX_LINE_DESCRIPTION)) return `A description holds at most ${MAX_LINE_DESCRIPTION} characters.`;
  if (lines.some((l) => l.partNumber.trim().length > MAX_LINE_LABEL || l.manufacturer.trim().length > MAX_LINE_LABEL)) {
    return `A part number or manufacturer holds at most ${MAX_LINE_LABEL} characters.`;
  }
  if (lines.some((l) => parseQuantity(l.quantity) === null)) return "Every quantity must be a positive number.";
  if (lines.some((l) => (parseQuantity(l.quantity) ?? 0) > MAX_LINE_QUANTITY)) return `A quantity can be at most ${MAX_LINE_QUANTITY.toLocaleString("en-US")}.`;
  if (lines.some((l) => parseCents(l.unitPrice) === null)) return "Every unit price must be a dollar amount.";
  if (lines.some((l) => l.total.trim() !== "" && parseCents(l.total) === null)) return "Every line total must be a dollar amount.";
  return writeProblem(r, draft);
}

const AMOUNT_FIELDS: ReadonlySet<PropertyKey> = new Set([...Object.keys(HEADER_AMOUNTS), "unitPrice", "total"]);

/** Whether a typed value stores what is already saved, as "1.5" does over "1.50". The server counts it as no change. */
function sameValue(field: PropertyKey, typed: unknown, saved: unknown): boolean {
  if (typed === saved) return true;
  if (typeof typed !== "string" || typeof saved !== "string") return false;
  if (typed.trim() === saved) return true;
  const read = AMOUNT_FIELDS.has(field) ? parseCents : field === "quantity" ? parseQuantity : () => null;
  const value = read(typed);
  return value !== null && value === read(saved);
}

function changed<T extends object>(base: T, edits: Partial<T>): (keyof T)[] {
  return (Object.keys(edits) as (keyof T)[]).filter((k) => edits[k] !== undefined && !sameValue(k, edits[k], base[k]));
}

const dollarsOf = (value: string) => (parseCents(value) ?? 0) / 100;

function lineBody(line: Partial<DraftLine>, fields: (keyof DraftLine)[]): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const f of fields) {
    const v = line[f];
    if (f === "quantity") body.quantity = Number(v);
    else if (f === "unitPrice") body.unitPrice = dollarsOf(String(v));
    else if (f === "total") {
      if (String(v).trim()) body.totalPrice = dollarsOf(String(v));
    }
    else if (f === "partNumber" || f === "manufacturer") body[f] = String(v).trim() || null;
    else if (f === "description") body.description = String(v).trim();
    else body[f] = v;
  }
  return body;
}

/** Whether a receipt OCR could not read holds details: a failed reading saves nothing, so a person typed them. */
export function hasTypedDetails(r: ServerReceipt): boolean {
  return Boolean(r.retailer || r.receiptDate || r.taxCents || r.shippingCents || r.tipCents || r.feeCents || r.discountCents) || r.receiptTotalCents !== null || r.lineItems.length > 0;
}

export function isDirty(r: ServerReceipt, draft: Draft): boolean {
  return planSave(r, draft).length > 0;
}

/**
 * The writes that bring the saved receipt to the draft. Lines are added before any is removed,
 * so the receipt never passes through having none.
 */
export function planSave(r: ServerReceipt, draft: Draft): SaveOp[] {
  const ops: SaveOp[] = [];
  const header = headerFromServer(r);
  const headerFields = changed(header, draft.header);
  if (headerFields.length > 0) {
    const body: Record<string, unknown> = {};
    for (const f of headerFields) {
      const v = draft.header[f] ?? "";
      body[f] = f === "retailer" || f === "receiptDate" || f === "currency" ? v.trim() : dollarsOf(v);
    }
    ops.push({ path: "", method: "PATCH", body });
  }
  for (const l of r.lineItems) {
    const edits = draft.lines[l.id];
    if (!edits || draft.removed.includes(l.id)) continue;
    const fields: (keyof DraftLine)[] = changed(lineFromServer(l), edits).filter((f) => f !== "total");
    // A typed total is sent when it differs from the stored one, or when the quantity or unit price
    // changes, since the server would otherwise recalculate it. A cleared total leaves it to the server.
    const totalChanged = !sameValue("total", edits.total, toDollars(l.totalPriceCents)) || fields.includes("quantity") || fields.includes("unitPrice");
    if (totalTyped(edits.total) && totalChanged) fields.push("total");
    if (fields.length > 0) ops.push({ path: `/line-items/${l.id}`, method: "PATCH", body: lineBody(edits, fields) });
  }
  for (const a of draft.added) {
    const all = Object.keys(EMPTY_LINE) as (keyof DraftLine)[];
    ops.push({ path: "/line-items", method: "POST", body: lineBody(a, all), addedKey: a.key });
  }
  for (const l of r.lineItems) {
    if (draft.removed.includes(l.id)) ops.push({ path: `/line-items/${l.id}`, method: "DELETE" });
  }
  return ops;
}
