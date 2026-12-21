/**
 * The books map: which QuickBooks account each named role books to, and which
 * QuickBooks Class each budget bucket books to. Finance edits it in the host;
 * income, gifts of goods and expense read it through this port, which the host
 * binds. Income books a donation disbursement's deposit to the BENEVITY_BANK role.
 */

/** The named roles a line or a deposit books to, one QuickBooks account each. */
export const BOOKS_MAP_ROLES = [
  "SHOPIFY_BANK",
  "SHOPIFY_CHARGE_REMAINDER",
  "SHOPIFY_FEES",
  "SHOPIFY_ADJUSTMENTS",
  "SHOPIFY_CUSTOM_ITEMS",
  "BENEVITY_BANK",
  "EXPENSE_PAYMENT",
  "EXPENSE_TIP",
  "EXPENSE_FEES",
  "INKIND_INCOME",
  "INKIND_CLEARING",
] as const;

export type BooksMapRole = (typeof BOOKS_MAP_ROLES)[number];

/** Roles removed from the books map. An expected deposit income stored before its lines named accounts may still carry one; nothing new may. */
export const RETIRED_BOOKS_MAP_ROLES = ["SHOPIFY_SALES", "BENEVITY_DONATIONS", "BENEVITY_MATCHES", "BENEVITY_FEES", "INKIND_EXPENSE", "FIXED_ASSETS"] as const;

export type RetiredBooksMapRole = (typeof RETIRED_BOOKS_MAP_ROLES)[number];

export function isRetiredBooksMapRole(value: string): value is RetiredBooksMapRole {
  return (RETIRED_BOOKS_MAP_ROLES as readonly string[]).includes(value);
}

export function isBooksMapRole(value: string): value is BooksMapRole {
  return (BOOKS_MAP_ROLES as readonly string[]).includes(value);
}

export interface BooksMap {
  /** QuickBooks account id per role; a role finance has not set is absent. */
  accounts(): Promise<Partial<Record<BooksMapRole, string>>>;
  /** QuickBooks Class id per budget-bucket id; a bucket without a Class is absent. */
  classes(): Promise<ReadonlyMap<number, string>>;
}
