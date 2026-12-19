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

/** The longest note a Problems Dismiss keeps. */
export const DISMISS_NOTE_MAX = 500;

/** The Problems list's name for flagged addresses. */
export const UNDELIVERABLE_LIBRARY = "email addresses";

/** What the Problems list's dismiss button and its confirm button say for an item: clearing a flagged address says the address is good. */
export const dismissLabels = (item: { library: string }): { button: string; confirm: string } =>
    item.library === UNDELIVERABLE_LIBRARY ? { button: "Mark address good", confirm: "Confirm address good" } : { button: "Dismiss", confirm: "Confirm dismiss" };
