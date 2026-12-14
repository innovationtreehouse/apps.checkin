// Reads a QuickBooks Online "Transaction List by Date" CSV export into the rows qb-match matches against,
// so a dry run needs no QuickBooks call. The report carries no transaction ids, so its rows cannot build batches.
import type { QbRow } from "./qb-match";

/**
 * The report's transaction types kept for matching, and the API entity each is read as by the
 * ground-truth pull. Every other type is dropped; a Bill Payment would count its Bill twice.
 */
export const KEPT_REPORT_TYPES: Readonly<Record<string, "Purchase" | "Bill">> = {
  Expense: "Purchase",
  Check: "Purchase",
  "Credit Card Expense": "Purchase",
  "Credit Card Credit": "Purchase",
  Bill: "Bill",
};

/** A kept report row, with the report's own columns for a person to read. */
export interface ReportRow extends QbRow {
  /** The row's position among the file's records, counting the title rows; its `qbId` is `report-row-<n>`. */
  reportRow: number;
  type: string;
  num: string;
  name: string;
  memo: string;
  account: string;
  split: string;
  /** The Amount column as the report signs it, in dollars. */
  amount: number;
}

export interface ReportRead {
  rows: ReportRow[];
  /** Whether a record before the header names the Transaction List by Date report. */
  titled: boolean;
  /** Dated rows of a type outside `KEPT_REPORT_TYPES`, counted by type. */
  dropped: Record<string, number>;
}

/** Splits CSV text into records: quoted fields, doubled quotes, newlines inside quotes, CRLF and a leading BOM. Refuses an unclosed quote. */
export function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.startsWith("﻿") ? text.slice(1) : text;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else field += c;
  }
  if (quoted) throw new Error("the CSV ends inside a quoted field; export the report again");
  if (field !== "" || record.length) {
    record.push(field);
    records.push(record);
  }
  return records;
}

/** A report amount in dollars: `1,234.56`, `$1,234.56`, `-1,234.56` or `(1,234.56)`; null when it is not one. */
export function parseReportAmount(raw: string): number | null {
  let s = raw.trim().replace(/[$,\s]/g, "");
  let sign = 1;
  if (/^\(.*\)$/.test(s)) {
    sign = -1;
    s = s.slice(1, -1);
  }
  if (s.startsWith("-")) {
    sign = -sign;
    s = s.slice(1);
  }
  if (!/^\d+(\.\d+)?$|^\.\d+$/.test(s)) return null;
  return sign * Number(s);
}

/** A report date, `MM/DD/YYYY` or `YYYY-MM-DD`, as `YYYY-MM-DD`; null for anything else, such as a title or footer cell. */
export function parseReportDate(raw: string): string | null {
  const s = raw.trim();
  let y: number, m: number, d: number;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (us) [m, d, y] = [Number(us[1]), Number(us[2]), Number(us[3])];
  else if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else return null;
  const at = new Date(Date.UTC(y, m - 1, d));
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== m - 1 || at.getUTCDate() !== d) return null;
  return at.toISOString().slice(0, 10);
}

const REQUIRED = ["Date", "Transaction Type", "Amount"] as const;
const OPTIONAL = ["Num", "Name", "Memo/Description", "Account", "Split"] as const;
type Column = (typeof REQUIRED)[number] | (typeof OPTIONAL)[number];

const norm = (s: string) => s.trim().toLowerCase();

/**
 * Reads the report's text. The header is the first record naming Date, Transaction Type and Amount;
 * records before it are the title. After it, only records whose Date cell is a date are transactions,
 * so blank, total and footer records fall away.
 */
export function readReportCsv(text: string): ReportRead {
  const records = parseCsv(text);
  const headerAt = records.findIndex((r) => REQUIRED.every((name) => r.some((cell) => norm(cell) === norm(name))));
  if (headerAt < 0) throw new Error(`no header row naming ${REQUIRED.join(", ")}; export the Transaction List by Date report as CSV`);
  const titled = records.slice(0, headerAt).some((r) => r.some((c) => norm(c) === "transaction list by date"));
  const header = records[headerAt].map(norm);
  const col = new Map<Column, number>();
  for (const name of [...REQUIRED, ...OPTIONAL]) {
    const at = header.indexOf(norm(name));
    if (at >= 0) col.set(name, at);
  }
  const cell = (r: string[], name: Column): string => {
    const at = col.get(name);
    return at === undefined ? "" : (r[at] ?? "").trim();
  };

  const rows: ReportRow[] = [];
  const dropped: Record<string, number> = {};
  records.slice(headerAt + 1).forEach((r, i) => {
    const date = parseReportDate(cell(r, "Date"));
    if (!date) return;
    const reportRow = headerAt + i + 2;
    const type = cell(r, "Transaction Type");
    const entity = Object.hasOwn(KEPT_REPORT_TYPES, type) ? KEPT_REPORT_TYPES[type] : undefined;
    if (!entity) {
      const key = type || "(no type)";
      dropped[key] = (dropped[key] ?? 0) + 1;
      return;
    }
    const amount = parseReportAmount(cell(r, "Amount"));
    if (amount === null) throw new Error(`report row ${reportRow}: the Amount "${cell(r, "Amount")}" is not an amount`);
    rows.push({
      qbId: `report-row-${reportRow}`,
      entity,
      date,
      total: Math.abs(amount),
      reportRow,
      type,
      num: cell(r, "Num"),
      name: cell(r, "Name"),
      memo: cell(r, "Memo/Description"),
      account: cell(r, "Account"),
      split: cell(r, "Split"),
      amount,
    });
  });
  return { rows, titled, dropped };
}
