import { pageArgs, ServiceError } from "@checkin/component-kit";
import type { Prisma } from "../generated/prisma/client";
import { receiptState } from "../workflows/receipt.machine";

/**
 * Narrows the org-wide receipt list: `state` to one machine state, `pushed` to whether it reached receiving,
 * `retailer` to a case-blind substring, `from`/`to` to the receipt's own date (inclusive), and
 * `minCents`/`maxCents` to its total (inclusive). `paging` returns one page, newest upload first.
 */
export interface ReceiptListFilter {
  state?: string;
  pushed?: boolean;
  retailer?: string;
  from?: string;
  to?: string;
  minCents?: number;
  maxCents?: number;
  paging?: { skip: number; take: number };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isoDate(params: URLSearchParams, name: string): string | undefined {
  const value = params.get(name) || undefined;
  if (value !== undefined && !ISO_DATE.test(value)) throw new ServiceError(400, `${name} must be a YYYY-MM-DD date, not "${value}"`);
  return value;
}

function cents(params: URLSearchParams, name: string): number | undefined {
  const value = params.get(name);
  if (value === null || value === "") return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new ServiceError(400, `${name} must be a whole number of cents, not "${value}"`);
  return n;
}

/** Reads the filter from the query; a malformed `pushed`, date or amount is a 400. `page` (with `limit`) asks for paging. */
export function parseListFilter(params: URLSearchParams): ReceiptListFilter {
  const filter: ReceiptListFilter = { state: params.get("state") || undefined };
  const pushed = params.get("pushed");
  if (pushed !== null && pushed !== "") {
    if (pushed !== "0" && pushed !== "1") throw new ServiceError(400, `pushed must be 0 or 1, not "${pushed}"`);
    filter.pushed = pushed === "1";
  }
  const retailer = params.get("retailer")?.trim();
  if (retailer) filter.retailer = retailer;
  const from = isoDate(params, "from");
  if (from) filter.from = from;
  const to = isoDate(params, "to");
  if (to) filter.to = to;
  const minCents = cents(params, "minCents");
  if (minCents !== undefined) filter.minCents = minCents;
  const maxCents = cents(params, "maxCents");
  if (maxCents !== undefined) filter.maxCents = maxCents;
  if (params.has("page")) filter.paging = pageArgs(params);
  return filter;
}

/** The where clause for `filter` within the org. An unknown state matches no rows. */
export function listFilterWhere(orgId: string, filter: ReceiptListFilter): Prisma.ReceiptWhereInput {
  const details: Prisma.ReceiptDetailWhereInput = {
    ...(filter.state ? { stage: receiptState(filter.state) ?? { in: [] } } : {}),
    ...(filter.retailer ? { retailer: { contains: filter.retailer, mode: "insensitive" } } : {}),
    ...(filter.from || filter.to ? { receiptDate: { ...(filter.from ? { gte: filter.from } : {}), ...(filter.to ? { lte: filter.to } : {}) } } : {}),
    ...(filter.minCents !== undefined || filter.maxCents !== undefined
      ? { receiptTotalCents: { ...(filter.minCents !== undefined ? { gte: filter.minCents } : {}), ...(filter.maxCents !== undefined ? { lte: filter.maxCents } : {}) } }
      : {}),
  };
  return {
    orgId,
    ...(Object.keys(details).length > 0 ? { details } : {}),
    ...(filter.pushed === undefined ? {} : { pushedAt: filter.pushed ? { not: null } : null }),
  };
}
