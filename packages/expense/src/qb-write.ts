// The QuickBooks entry an expense posts, composed from the rows the outbound gateway passed. No
// database: the poster reads the rows and the host's gateway strips them before this runs.
import { isQuickBooksId, type TxnWrite } from "@checkin/quickbooks";
import type { ExpensePosting, OutboundBag } from "./contract";
import { allocateCents } from "@checkin/money";
import type { Expense, ExpenseLineItem } from "./db/schema";

/** How an expense pays from its payment account: a credit card by card, a bank account by cash; any other type pays nothing. */
export function paymentTypeOf(accountType: string | undefined): ExpensePosting["paymentType"] | null {
  if (accountType === "Credit Card") return "CreditCard";
  if (accountType === "Bank") return "Cash";
  return null;
}

export type LineAmounts = Pick<ExpenseLineItem, "totalPriceCents" | "allocatedTaxCents" | "allocatedShippingCents" | "allocatedDiscountCents">;

/** What a line posts: its price plus its share of tax and shipping, less its share of the discount. */
export function lineCents(l: LineAmounts): number {
  return l.totalPriceCents + (l.allocatedTaxCents ?? 0) + (l.allocatedShippingCents ?? 0) - (l.allocatedDiscountCents ?? 0);
}

type AllocationLine = Pick<ExpenseLineItem, "id" | "totalPriceCents">;

/** The expense's tax, shipping and discount split over its lines by price; lines in id order, so a tie goes to the earlier line. */
export function allocationsFor(expense: Pick<Expense, "taxCents" | "shippingCents" | "discountCents">, lineItems: AllocationLine[]) {
  const lines = [...lineItems].sort((a, b) => a.id - b.id);
  const weights = lines.map((li) => li.totalPriceCents);
  const allocate = (totalCents: number) => {
    const parts = allocateCents(totalCents, weights);
    return new Map(lines.map((li, i) => [li.id, parts[i]]));
  };
  return {
    taxAlloc: allocate(expense.taxCents),
    shippingAlloc: allocate(expense.shippingCents),
    discountAlloc: allocate(expense.discountCents),
  };
}

/** What each of the expense's lines books at, by line id, before QuickBooks processing stores the allocations. */
export function bookedLineCents(expense: Pick<Expense, "taxCents" | "shippingCents" | "discountCents">, lineItems: AllocationLine[]): Map<number, number> {
  const { taxAlloc, shippingAlloc, discountAlloc } = allocationsFor(expense, lineItems);
  return new Map(lineItems.map((li) => [li.id, lineCents({
    totalPriceCents: li.totalPriceCents,
    allocatedTaxCents: taxAlloc.get(li.id)!,
    allocatedShippingCents: shippingAlloc.get(li.id)!,
    allocatedDiscountCents: discountAlloc.get(li.id)!,
  })]));
}

/**
 * `unpostable`: the expense's own data cannot make an entry, so it waits for finance. `error`: a
 * field did not pass the gateway, which a retry may clear.
 */
export type Built =
  | { write: TxnWrite; lineAccounts: Map<number, string>; tipAccountId: string | null; feeAccountId: string | null }
  | { queue: string }
  | { noClass: string }
  | { unpostable: string }
  | { error: string };

type Row = Record<string, unknown>;

function isRow(v: unknown): v is Row {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function rowsOf(v: unknown): Row[] {
  if (Array.isArray(v)) return v.filter(isRow);
  return isRow(v) ? [v] : [];
}

function text(r: Row | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" ? v : null;
}

function int(r: Row | undefined, field: string): number | null {
  const v = r?.[field];
  return typeof v === "number" ? v : null;
}

type WriteLineRow = { id: number; description: string; account: string | null; amountCents: number };

const notPassed = (field: string) => ({ error: `${field} did not pass the outbound gateway` });

/** A line as the gateway passed it; null when a field the write needs did not pass. */
function writeLineRow(r: Row): WriteLineRow | null {
  const id = int(r, "id");
  const description = text(r, "description");
  const totalPriceCents = int(r, "totalPriceCents");
  if (id === null || description === null || totalPriceCents === null || !("resolvedQbAccount" in r)) return null;
  const amountCents = lineCents({
    totalPriceCents,
    allocatedTaxCents: int(r, "allocatedTaxCents"),
    allocatedShippingCents: int(r, "allocatedShippingCents"),
    allocatedDiscountCents: int(r, "allocatedDiscountCents"),
  });
  return { id, description, account: text(r, "resolvedQbAccount") || null, amountCents };
}

/** Each line's QuickBooks Class, from its budget bucket. */
function lineClasses(stripped: OutboundBag, lines: WriteLineRow[]): Map<number, string> | { noClass: string } {
  const bucketOf = new Map(rowsOf(stripped.LineItemOwnerApproval).map((a) => [int(a, "lineItemId"), int(a, "budgetOwnerId")]));
  const buckets = new Map(rowsOf(stripped.BudgetOwner).map((b) => [int(b, "id"), b]));
  const classes = new Map<number, string>();
  for (const l of lines) {
    const bucketId = bucketOf.get(l.id) ?? null;
    const bucket = bucketId === null ? undefined : buckets.get(bucketId);
    if (!bucket) return { noClass: `Line "${l.description}" has no budget bucket, so it has no QuickBooks Class` };
    const classId = text(bucket, "quickBooksClassId");
    if (!classId) {
      return { noClass: `Budget bucket '${text(bucket, "name")}' has no QuickBooks Class; set it on the Budgets page` };
    }
    classes.set(l.id, classId);
  }
  return classes;
}

type WriteLine = { amountCents: number; accountId: string; classId: string; description: string };

/** An amount that books as its own line: the expense's field, its name, and the books map's account for it. */
type OwnLine = { field: "tipCents" | "feeCents"; name: string; account: string; description: string };

const TIP: OwnLine = { field: "tipCents", name: "tip", account: "tips", description: "Tip" };
const FEE: OwnLine = { field: "feeCents", name: "fee", account: "fees", description: "Fee" };

/**
 * The expense's tip or fee as a line of its own on the books map's account for it, in the Class of
 * the line that books the most; null when the amount is zero.
 */
function ownLine(kind: OwnLine, expense: Row, lines: WriteLineRow[], classes: Map<number, string>, accountId: string | null): WriteLine | { unpostable: string } | { error: string } | null {
  if (!(kind.field in expense)) return notPassed(`the expense's ${kind.name}`);
  const cents = int(expense, kind.field) ?? 0;
  if (cents === 0) return null;
  if (!accountId) return { unpostable: `the expense has a ${kind.name} and the books map has no ${kind.account} account` };
  const largest = lines.reduce((a, b) => (b.amountCents > a.amountCents ? b : a));
  return { amountCents: cents, accountId, classId: classes.get(largest.id)!, description: kind.description };
}

/** What the memo says of an expense booked on a signed note. */
const NOTE_MEMO = "(note in lieu of receipt)";

/**
 * The entry to create, from the rows the outbound gateway passed; each line keeps its own account
 * and its bucket's Class. A field the write needs that did not pass fails the post; one that passed
 * empty makes the expense unpostable.
 */
export function composeWrite(stripped: OutboundBag, posting: Pick<ExpensePosting, "paymentType" | "paymentAccountId" | "tipAccountId" | "feeAccountId">): Built {
  const [expense] = rowsOf(stripped.Expense);
  if (!expense || !("receiptDate" in expense)) return notPassed("the expense's receipt date");
  const txnDate = text(expense, "receiptDate");
  if (!txnDate) return { unpostable: "the expense has no receipt date" };
  const needsReimbursement = expense.needsReimbursement;
  if (typeof needsReimbursement !== "boolean") return notPassed("the expense's reimbursement flag");
  if (!("ExpenseLineItem" in stripped)) return notPassed("the expense's lines");
  const items = rowsOf(stripped.ExpenseLineItem);
  if (items.length === 0) return { unpostable: "the expense has no lines" };
  const lines: WriteLineRow[] = [];
  for (const item of items) {
    const line = writeLineRow(item);
    if (!line) return notPassed("a line's id, description, price or account");
    lines.push(line);
  }
  const unresolved = lines.find((l) => !l.account);
  if (unresolved) return { unpostable: `line "${unresolved.description}" has no resolved QuickBooks account` };
  // Refused here, before any QuickBooks call, so the drain counts it as no call made.
  const notAnId = lines.find((l) => !isQuickBooksId(l.account!));
  if (notAnId) return { unpostable: `line "${notAnId.description}" has account "${notAnId.account}", not a QuickBooks id` };
  const accounts = new Map(lines.map((l) => [l.id, l.account!]));
  const classes = lineClasses(stripped, lines);
  if ("noClass" in classes) return classes;
  const writeLines: WriteLine[] = lines.map((l) => ({
    amountCents: l.amountCents,
    accountId: accounts.get(l.id)!,
    classId: classes.get(l.id)!,
    description: l.description,
  }));
  const tip = ownLine(TIP, expense, lines, classes, posting.tipAccountId);
  if (tip && !("amountCents" in tip)) return tip;
  if (tip) writeLines.push(tip);
  const fee = ownLine(FEE, expense, lines, classes, posting.feeAccountId);
  if (fee && !("amountCents" in fee)) return fee;
  if (fee) writeLines.push(fee);
  const isNote = expense.noteInLieuOfReceipt;
  if (typeof isNote !== "boolean") return notPassed("the expense's note mark");
  const memo = [text(expense, "vendorName"), isNote ? NOTE_MEMO : null].filter(Boolean).join(" ") || undefined;

  if (needsReimbursement) {
    const vendorId = text(rowsOf(stripped.ExpenseReimburseeVendor)[0], "qbVendorId");
    if (!vendorId) return { queue: "the reimbursee has no QuickBooks Vendor" };
    return { write: { entity: "Bill", fields: { txnDate, vendorId, lines: writeLines, memo } }, lineAccounts: accounts, tipAccountId: tip?.accountId ?? null, feeAccountId: fee?.accountId ?? null };
  }
  return {
    write: {
      entity: "Purchase",
      fields: { txnDate, paymentType: posting.paymentType, accountId: posting.paymentAccountId, lines: writeLines, memo },
    },
    lineAccounts: accounts,
    tipAccountId: tip?.accountId ?? null,
    feeAccountId: fee?.accountId ?? null,
  };
}
