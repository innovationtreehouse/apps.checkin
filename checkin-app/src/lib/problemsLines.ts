import { UNDELIVERABLE_LIBRARY } from "@/lib/emailUndeliverableLabel";

/** The Problems line for a source whose read failed: the library's stuck items, the failed-email count, or the Shopify reader's runs. */
export const unreadLine = (library: string): string => {
    if (library === "email") return "Failed email sends could not be counted.";
    if (library === "Shopify reader") return "The Shopify reader's runs could not be read.";
    return `Could not read the stuck items in ${library}.`;
};

/** The most of s-read's error text a Problems line or the payments page carries; Diagnostics shows all of it. */
export const SHOPIFY_READ_ERROR_MAX_CHARS = 300;

/** s-read's error text, cut to SHOPIFY_READ_ERROR_MAX_CHARS. */
export const shopifyReadErrorText = (error: string): string =>
    error.length > SHOPIFY_READ_ERROR_MAX_CHARS ? `${error.slice(0, SHOPIFY_READ_ERROR_MAX_CHARS)}…` : error;

/** Steps whose items a person settles on a page of their own, by `library:step`. */
const SETTLED_ON_PAGE = new Set(["income:QuickBooks posting", "income:QuickBooks posting over cap", "expense:QuickBooks posting", "expense:QuickBooks processing", "gifts:QuickBooks posting"]);

/** Whether a person settles this item on its own page, so it can't be dismissed and no dismissal hides it: a step above, or an item its library marks. */
export const settledOnPage = (item: { library: string; step: string; settledOnPage?: boolean }): boolean =>
    item.settledOnPage === true || SETTLED_ON_PAGE.has(`${item.library}:${item.step}`);

/** Where a person settles such an item: finance skips or matches a gift on the in-kind queue, not on the gift's page. */
export const settleHref = (item: { library: string; href: string | null }): string | null => (item.library === "gifts" ? "/donations/in-kind" : item.href);

/** Why such an item can't be dismissed, and where it is settled. */
export const SETTLE_ON_PAGE = "This item can't be dismissed. If it was done by hand, settle it on its own page, linked from the Problems list.";

/** The longest note a Problems Dismiss keeps. */
export const DISMISS_NOTE_MAX = 500;

/** What the Problems list's dismiss button and its confirm button say for an item: clearing a flagged address says the address is good. */
export const dismissLabels = (item: { library: string }): { button: string; confirm: string } =>
    item.library === UNDELIVERABLE_LIBRARY ? { button: "Mark address good", confirm: "Confirm address good" } : { button: "Dismiss", confirm: "Confirm dismiss" };
