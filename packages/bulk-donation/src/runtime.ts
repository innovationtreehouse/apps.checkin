import { catalogSettingsMessage, defineRuntime, NotWiredError, ServiceError } from "@checkin/component-kit";
import { z } from "zod";
import type { QboAccountList } from "@checkin/quickbooks";
import type {
  BulkDonationConfig,
  BulkDonationPrincipal,
  CatalogLookup,
  DonorLetterMail,
  IncomeDeposits,
  InKindAccounts,
  InKindCapital,
  InKindDirectory,
  InKindQbPosting,
  InventoryApply,
  OwnerDirectory,
} from "./contract";

const INERT_OWNERS: OwnerDirectory = { list: async () => [] };
/** An unbound catalog says so rather than answer "no item". */
const INERT_CATALOG: CatalogLookup = {
  search: async () => {
    throw new NotWiredError("CatalogLookup.search");
  },
  getItem: async () => {
    throw new NotWiredError("CatalogLookup.getItem");
  },
};
const INERT_INVENTORY: InventoryApply = {
  apply: async () => {
    throw new NotWiredError("InventoryApply (X11)");
  },
  failureReason: async () => null,
};

/** Nobody holds a role or is conflicted, so nobody can decide a gift. */
const INERT_IN_KIND: InKindDirectory = {
  financeHolders: async () => [],
  boardMembers: async () => [],
  householdsOf: async (ids) => new Map(ids.map((id) => [id, [id]])),
  householdsSharingSurname: async (checks) => checks.map(() => false),
  bucketsApprovedBy: async () => [],
  largeValueCents: async () => 50_000,
};

const notWired = (what: string) => async (): Promise<never> => {
  throw new NotWiredError(what);
};

/** Unbound, no gift goes to capital review; a review step or a registration says it is not wired. */
const INERT_CAPITAL: InKindCapital = {
  reviewNeeded: async () => false,
  review: {
    designationInput: z.never(),
    periodInput: z.never(),
    designate: notWired("InKindCapital.review.designate"),
    setPeriod: notWired("InKindCapital.review.setPeriod"),
  },
  register: notWired("InKindCapital.register"),
};

/** Unbound, no part resolves, so every gift line waits for finance to set its account. */
const INERT_ACCOUNTS: InKindAccounts = { resolve: async (_orgId, parts) => parts.map((p) => ({ lineId: p.lineId, reason: "The expense account rules are not connected" })) };

export { NotWiredError };

export const bulkDonationRuntime = defineRuntime<BulkDonationConfig, BulkDonationPrincipal>("bulk-donation");
const requireRuntime = bulkDonationRuntime.require;

export const configureBulkDonation = bulkDonationRuntime.configure;

/** The acting host user. A 401 if absent: host admission runs before any route body. */
export const getPrincipal = bulkDonationRuntime.getPrincipal;

/** The current request's org id, the scope of every donation row. */
export const getOrgId = bulkDonationRuntime.getOrgId;

export const assertOrg = bulkDonationRuntime.assertOrg;

/** A catalog that needs fixing, unbound or its database missing, as the 503 a person reads; any other failure is rethrown. */
export function catalogNotConnected(err: unknown): never {
  const message = catalogSettingsMessage(err);
  throw message ? new ServiceError(503, message) : err;
}

export function getOwnerDirectory(): OwnerDirectory {
  return requireRuntime().owners ?? INERT_OWNERS;
}

export function getCatalogLookup(): CatalogLookup {
  return requireRuntime().catalog ?? INERT_CATALOG;
}

export function getInKindDirectory(): InKindDirectory {
  return requireRuntime().inKind ?? INERT_IN_KIND;
}

export function getInKindCapital(): InKindCapital {
  return requireRuntime().capital ?? INERT_CAPITAL;
}

export function getInKindAccounts(): InKindAccounts {
  return requireRuntime().partAccounts ?? INERT_ACCOUNTS;
}

export function getInventoryApply(): InventoryApply {
  return requireRuntime().inventory ?? INERT_INVENTORY;
}

/** The in-kind drain's QuickBooks binding; undefined where QuickBooks is not wired, and the drain answers "unbound". */
export function getInKindQbPosting(): InKindQbPosting | undefined {
  return requireRuntime().inKindQb;
}

/** The day a moment falls on in the org's time zone, the calendar gifts are dated in. */
export async function orgDay(at: Date): Promise<string> {
  return requireRuntime().orgDay?.(at) ?? at.toISOString().slice(0, 10);
}

/** The host's mail out for donor letters; undefined until the host binds it, and nothing is handed over. */
export function getDonorLetterMail(): DonorLetterMail | undefined {
  return requireRuntime().donorLetters;
}

/** Income's deposit ports; undefined until the host binds them, and nothing is handed over. */
export function getIncomeDeposits(): IncomeDeposits | undefined {
  return requireRuntime().deposits;
}

const NO_QUICKBOOKS: QboAccountList = async () => {
  throw new ServiceError(503, "QuickBooks is not connected.");
};

/** QuickBooks' live account list; unbound, every read answers 503. */
export function getQuickBooksAccounts(): QboAccountList {
  return requireRuntime().quickBooksAccounts ?? NO_QUICKBOOKS;
}
