import type { QbKey } from "./client";

// Not re-exported from index.ts, and package.json exports only ".", so callers write through
// findOrCreate / createVendor, which look the key up before every create. A registered symbol,
// so a second loaded copy of this module keys the same method.
export const CREATE = Symbol.for("@checkin/quickbooks.create");
// The in-kind journal-entry create, reachable only through findOrCreateInKindJournal.
export const CREATE_JOURNAL = Symbol.for("@checkin/quickbooks.create-journal");
// The sandbox-only Class, Account and Customer create, reachable only through the sandbox setup.
export const CREATE_SANDBOX_LIST = Symbol.for("@checkin/quickbooks.create-sandbox-list");
/** A hand-built key, for this package's own tests. [CREATE] and [CREATE_JOURNAL] still run assertAppKey on it. */
export const uncheckedKey = (key: string): QbKey => key as QbKey;
