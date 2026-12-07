// Operator script: ties each read receipt to the QuickBooks transaction it was booked as, and writes
// import batches that pass the import route's checks, plus a review list of everything left out.
// Run by hand: npx tsx packages/receipt/scripts/qb-match.ts --prep <dir> --qb <ground-truth.json> [--max-days N]
// Dry run, with no QuickBooks call: --qb-csv <report.csv> in place of --qb; it writes the review list and no batches.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { dollarsToCents } from "@checkin/money";
import type { OcrData } from "../src/contract";
import { checkImportBatch } from "../src/lib/importBatch";
import { isIsoDate } from "../src/lib/missingDetails";
import { MAX_IMPORT_BATCH, type ImportReceiptSchema } from "../src/lib/schemas";
import { MAX_UPLOAD_BODY_BYTES } from "../src/routes/_shared";
import { readOcrRecord } from "./ocr-batch";
import { readManifest, type PrepUnit } from "./prep-files";
import { readReportCsv, type ReportRow } from "./qb-report-csv";

type ImportRow = z.input<typeof ImportReceiptSchema>;

/** Room left under the route's body cap for the JSON around the rows. */
const BODY_MARGIN = 64 * 1024;
/** Lines plus shipping and tax less discount may differ from the total by this many cents. */
const RECONCILE_CENTS = 2;
const DAY_MS = 86_400_000;

/** The fields read from `@checkin/quickbooks`'s ground-truth file (`npm run pull -w @checkin/quickbooks`). */
export const QbRowSchema = z.object({
  qbId: z.string().min(1),
  entity: z.string().min(1),
  date: z.string(),
  total: z.union([z.number(), z.string()]),
});
export type QbRow = z.infer<typeof QbRowSchema>;

export interface ReviewItem {
  unitId: string;
  reason: string;
  qbIds?: string[];
}

interface Matched {
  unit: PrepUnit;
  data: OcrData;
  qb: QbRow;
}

const centsOf = (v: number | string): number | null => {
  try {
    return dollarsToCents(v);
  } catch {
    return null;
  }
};

const lineCents = (l: OcrData["lineItems"][number]): number =>
  l.totalPrice !== undefined ? dollarsToCents(l.totalPrice) : Math.round(l.quantity * dollarsToCents(l.unitPrice));

/** Whether the lines, shipping and tax, less the discount, come to the total. */
export function reconciles(d: OcrData): boolean {
  if (d.receiptTotal === null) return false;
  const sum = d.lineItems.reduce((acc, l) => acc + lineCents(l), 0) + dollarsToCents(d.shipping) + dollarsToCents(d.tax) - dollarsToCents(d.discount);
  return Math.abs(sum - dollarsToCents(d.receiptTotal)) <= RECONCILE_CENTS;
}

/** QuickBooks rows by total in cents. */
export function indexByTotal(rows: readonly QbRow[]): Map<number, QbRow[]> {
  const byTotal = new Map<number, QbRow[]>();
  for (const r of rows) {
    const cents = centsOf(r.total);
    if (cents) byTotal.set(cents, [...(byTotal.get(cents) ?? []), r]);
  }
  return byTotal;
}

/** The QuickBooks rows at the receipt's total and within `maxDays` of its date. */
export function candidatesFor(d: OcrData, byTotal: Map<number, QbRow[]>, maxDays: number): QbRow[] {
  if (d.receiptTotal === null) return [];
  const at = Date.parse(`${d.receiptDate}T00:00:00Z`);
  return (byTotal.get(dollarsToCents(d.receiptTotal)) ?? []).filter((r) => Math.abs(Date.parse(`${r.date}T00:00:00Z`) - at) <= maxDays * DAY_MS);
}

/** Why a reading cannot be imported as it stands, or null when it can be matched. */
export function unreadyReason(d: OcrData): string | null {
  if (!d.retailer.trim()) return "no retailer was read";
  if (!isIsoDate(d.receiptDate)) return "no date was read";
  if (d.receiptTotal === null || d.receiptTotal <= 0) return "no total was read";
  if (d.lineItems.length === 0) return "no line items were read";
  if (d.lineItems.some((l) => !l.description.trim())) return "a line has no description";
  if (!reconciles(d)) return "the lines, shipping and tax, less the discount, do not come to the total";
  return null;
}

/** The import row for a matched receipt, with its file as base64. */
export function toImportRow(m: Matched, file: Buffer): ImportRow {
  const d = m.data;
  return {
    importSourceId: m.unit.unitId,
    qbTxnId: m.qb.qbId,
    qbEntity: m.qb.entity,
    retailer: d.retailer.trim(),
    receiptNumber: d.receiptNumber ?? null,
    orderNumber: d.orderNumber ?? null,
    receiptDate: d.receiptDate,
    currency: d.currency,
    shippingCents: dollarsToCents(d.shipping),
    taxCents: dollarsToCents(d.tax),
    discountCents: dollarsToCents(d.discount),
    receiptTotalCents: dollarsToCents(d.receiptTotal ?? 0),
    mimeType: m.unit.mimeType,
    fileBase64: file.toString("base64"),
    lineItems: d.lineItems.map((l, i) => ({
      lineNumber: i + 1,
      description: l.description.trim(),
      partNumber: l.partNumber ?? null,
      manufacturer: l.manufacturer ?? null,
      quantity: l.quantity,
      unitPriceCents: dollarsToCents(l.unitPrice),
      totalPriceCents: lineCents(l),
      isDelayed: l.isDelayed,
    })),
  };
}

/** The better of two readings of one purchase: more lines, then an attached file over the body, then the lower id. */
function richer(a: Matched, b: Matched): Matched {
  if (a.data.lineItems.length !== b.data.lineItems.length) return a.data.lineItems.length > b.data.lineItems.length ? a : b;
  if (a.unit.kind !== b.unit.kind) return a.unit.kind === "file" ? a : b;
  return a.unit.unitId <= b.unit.unitId ? a : b;
}

/**
 * One reading per QuickBooks transaction. Units of one message that share it are one purchase read
 * twice (the body and its attachment), so the richer stays. Units of different messages that share
 * it go to review: a resend, or two purchases booked together, is a person's call.
 */
export function onePerTransaction(matches: readonly Matched[]): { kept: Matched[]; review: ReviewItem[] } {
  const byTxn = new Map<string, Matched[]>();
  for (const m of matches) byTxn.set(m.qb.qbId, [...(byTxn.get(m.qb.qbId) ?? []), m]);
  const kept: Matched[] = [];
  const review: ReviewItem[] = [];
  for (const [qbId, group] of byTxn) {
    const messages = new Set(group.map((m) => m.unit.messageId));
    if (messages.size === 1) {
      const best = group.reduce(richer);
      kept.push(best);
      for (const m of group) if (m !== best) review.push({ unitId: m.unit.unitId, reason: `the same purchase as ${best.unit.unitId}, which is imported instead`, qbIds: [qbId] });
    } else {
      for (const m of group) review.push({ unitId: m.unit.unitId, reason: "another message matched the same QuickBooks transaction", qbIds: [qbId] });
    }
  }
  return { kept, review };
}

/** Rows packed into batches of at most 50 whose JSON body fits under the route's cap; a row too large alone goes to review. */
export function packBatches(rows: readonly ImportRow[], maxBytes = MAX_UPLOAD_BODY_BYTES - BODY_MARGIN): { batches: ImportRow[][]; review: ReviewItem[] } {
  const batches: ImportRow[][] = [];
  const review: ReviewItem[] = [];
  let current: ImportRow[] = [];
  let size = 2;
  for (const row of rows) {
    const rowBytes = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (rowBytes + 2 > maxBytes) {
      review.push({ unitId: row.importSourceId, reason: "the file is too large for the import route; upload it by hand" });
      continue;
    }
    if (current.length === MAX_IMPORT_BATCH || size + rowBytes > maxBytes) {
      batches.push(current);
      current = [];
      size = 2;
    }
    current.push(row);
    size += rowBytes;
  }
  if (current.length) batches.push(current);
  return { batches, review };
}

export interface MatchResult {
  batches: ImportRow[][];
  review: ReviewItem[];
}

/** Matches every read unit and returns the import batches and the review list. */
export function matchAll(prepDir: string, units: readonly PrepUnit[], qbRows: readonly QbRow[], maxDays: number): MatchResult {
  const byTotal = indexByTotal(qbRows);
  const review: ReviewItem[] = [];
  const matches: Matched[] = [];
  for (const unit of units) {
    const record = readOcrRecord(prepDir, unit.unitId);
    if (!record) {
      review.push({ unitId: unit.unitId, reason: "not read yet; run ocr-batch" });
      continue;
    }
    if (!record.result.success) {
      review.push({ unitId: unit.unitId, reason: `the reading failed: ${record.result.error}` });
      continue;
    }
    const data = record.result.data;
    const unready = unreadyReason(data);
    if (unready) {
      review.push({ unitId: unit.unitId, reason: unready });
      continue;
    }
    const candidates = candidatesFor(data, byTotal, maxDays);
    if (candidates.length !== 1) {
      const reason = candidates.length === 0 ? `no QuickBooks transaction at this total within ${maxDays} days` : `${candidates.length} QuickBooks transactions at this total within ${maxDays} days`;
      review.push({ unitId: unit.unitId, reason, qbIds: candidates.map((c) => c.qbId) });
      continue;
    }
    matches.push({ unit, data, qb: candidates[0] });
  }

  const { kept, review: shared } = onePerTransaction(matches);
  review.push(...shared);

  const rows: ImportRow[] = [];
  for (const m of kept) {
    const row = toImportRow(m, readFileSync(join(prepDir, m.unit.path)));
    const checked = checkImportBatch([row]);
    if (checked.ok) rows.push(row);
    else review.push({ unitId: m.unit.unitId, reason: `the import would refuse it: ${checked.problems.join("; ")}`, qbIds: [m.qb.qbId] });
  }
  const packed = packBatches(rows);
  return { batches: packed.batches, review: [...review, ...packed.review] };
}

/** Reads and checks the ground-truth file. */
export function readQbRows(path: string): QbRow[] {
  const parsed = z.array(QbRowSchema).safeParse(JSON.parse(readFileSync(path, "utf-8")));
  if (!parsed.success) throw new Error(`${path} is not a QuickBooks ground-truth file: ${parsed.error.issues[0]?.message ?? "bad shape"}`);
  return parsed.data;
}

const BATCH_FILE = /^batch-\d+\.json$/;

/** Writes `<prepDir>/review.json` and returns its path. */
export function writeReview(prepDir: string, review: readonly ReviewItem[]): string {
  const path = join(prepDir, "review.json");
  writeFileSync(path, JSON.stringify(review, null, 2));
  return path;
}

/** Replaces `<prepDir>/batches/` with the new batches and writes `review.json`. */
export function writeResult(prepDir: string, result: MatchResult): string {
  const dir = join(prepDir, "batches");
  if (existsSync(dir)) for (const f of readdirSync(dir).filter((x) => BATCH_FILE.test(x))) rmSync(join(dir, f));
  mkdirSync(dir, { recursive: true });
  result.batches.forEach((batch, i) => writeFileSync(join(dir, `batch-${String(i + 1).padStart(3, "0")}.json`), JSON.stringify(batch)));
  writeReview(prepDir, result.review);
  return dir;
}

/** A review reason with its unit ids, counts and error text taken out, so like reasons count together. */
export function reasonGroup(reason: string): string {
  if (reason.startsWith("the same purchase as ")) return "the same purchase as another unit of its message";
  return reason.split(": ")[0].replace(/^\d+ QuickBooks transactions/, "several QuickBooks transactions");
}

export interface DryRunSummary {
  matched: number;
  review: number;
  reviewByReason: Record<string, number>;
  transactions: number;
  unmatchedTransactions: number;
}

/** Counts a dry run's matches, its review list by reason, and the report rows no receipt matched. */
export function summarizeDryRun(result: MatchResult, reportRows: readonly QbRow[]): DryRunSummary {
  const matchedIds = new Set(result.batches.flat().map((r) => r.qbTxnId));
  const reviewByReason: Record<string, number> = {};
  for (const r of result.review) {
    const key = reasonGroup(r.reason);
    reviewByReason[key] = (reviewByReason[key] ?? 0) + 1;
  }
  return {
    matched: matchedIds.size,
    review: result.review.length,
    reviewByReason,
    transactions: reportRows.length,
    unmatchedTransactions: reportRows.filter((r) => !matchedIds.has(r.qbId)).length,
  };
}

const csvCell = (v: string | number | null | undefined): string => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One CSV line per matched receipt, beside the report row it matched, for a person to read. */
export function matchedCsv(result: MatchResult, reportRows: readonly ReportRow[]): string {
  const byId = new Map(reportRows.map((r) => [r.qbId, r]));
  const head = ["unitId", "retailer", "receiptDate", "receiptTotal", "reportRow", "date", "type", "num", "name", "memo", "account", "amount"];
  const lines = result.batches.flat().map((row) => {
    const r = byId.get(row.qbTxnId);
    if (!r) throw new Error(`${row.importSourceId} matched ${row.qbTxnId}, which is not a row of the report`);
    return [row.importSourceId, row.retailer, row.receiptDate, (row.receiptTotalCents / 100).toFixed(2), r.reportRow, r.date, r.type, r.num, r.name, r.memo, r.account, r.amount.toFixed(2)].map(csvCell).join(",");
  });
  return [head.join(","), ...lines].join("\n") + "\n";
}

/**
 * Matches against a QuickBooks report export and writes `review.json` and `dry-run-matched.csv`. It
 * writes no batches: the report has no QuickBooks transaction ids, so batches need the `--qb` pull.
 */
export function dryRunFromReport(prepDir: string, units: readonly PrepUnit[], reportRows: readonly ReportRow[], maxDays: number): { summary: DryRunSummary; reviewPath: string; matchedPath: string } {
  const result = matchAll(prepDir, units, reportRows, maxDays);
  const reviewPath = writeReview(prepDir, result.review);
  const matchedPath = join(prepDir, "dry-run-matched.csv");
  writeFileSync(matchedPath, matchedCsv(result, reportRows));
  return { summary: summarizeDryRun(result, reportRows), reviewPath, matchedPath };
}

const USAGE = "usage: qb-match.ts --prep <dir> (--qb <ground-truth.json> | --qb-csv <report.csv>) [--max-days N]";

async function main(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: { prep: { type: "string" }, qb: { type: "string" }, "qb-csv": { type: "string" }, "max-days": { type: "string" } },
  });
  const { prep, qb } = values;
  const csvPath = values["qb-csv"];
  if (!prep || Boolean(qb) === Boolean(csvPath)) throw new Error(USAGE);
  const maxDays = Number(values["max-days"] ?? 10);
  if (!Number.isInteger(maxDays) || maxDays < 0) throw new Error("--max-days must be a whole number of days");
  const units = readManifest(prep).units;

  if (csvPath) {
    const report = readReportCsv(readFileSync(csvPath, "utf-8"));
    if (!report.titled) console.log(`warning: ${csvPath} does not name the Transaction List by Date report above its header; check it is that report`);
    for (const [type, n] of Object.entries(report.dropped).sort()) console.log(`dropped from the report: ${n} ${type}`);
    const { summary, reviewPath, matchedPath } = dryRunFromReport(prep, units, report.rows, maxDays);
    console.log(`dry run against ${csvPath}: no QuickBooks calls, no batches written`);
    console.log(`matched: ${summary.matched} → ${matchedPath}`);
    console.log(`for review: ${summary.review} → ${reviewPath}`);
    for (const [reason, n] of Object.entries(summary.reviewByReason).sort((a, b) => b[1] - a[1])) console.log(`  ${n}  ${reason}`);
    console.log(`transactions left unmatched: ${summary.unmatchedTransactions} of ${summary.transactions}`);
    if (existsSync(join(prep, "batches")) && readdirSync(join(prep, "batches")).some((f) => BATCH_FILE.test(f))) {
      console.log(`batches already in ${join(prep, "batches")} are from an earlier --qb run and were left as they were`);
    }
    console.log("to build the import batches, pull QuickBooks once and run again with --qb");
    return;
  }
  if (!qb) throw new Error(USAGE);

  const result = matchAll(prep, units, readQbRows(qb), maxDays);
  const dir = writeResult(prep, result);
  const rows = result.batches.reduce((n, b) => n + b.length, 0);
  console.log(`ready: ${rows} receipts in ${result.batches.length} batches → ${dir}`);
  console.log(`for review: ${result.review.length} → ${join(prep, "review.json")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
