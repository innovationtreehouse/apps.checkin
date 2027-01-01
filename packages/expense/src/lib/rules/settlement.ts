import type { FindOrCreateResult, PostFailure } from "@checkin/quickbooks";
import type { ExpenseQbTxnEntity } from "../../generated/prisma/enums";
import type { OwnEntry } from "../../services/qbMatchService";

/** A post's QuickBooks result: findOrCreate's, or the key lookup's when it settles the expense first. */
export type PostResult = FindOrCreateResult | { kind: "lookup"; own: Exclude<OwnEntry, { kind: "none" }> };

/**
 * The step a post takes with its result. `link`: the app's own entry. `match`: an entry found by
 * amount. `fail`: a failed post, under the failure's own note unless one is given. `settle`: waits
 * for finance in `state`, raising QB_POST_HELD with `flag` when there is one. `release`: the state
 * from before the claim goes back.
 */
export type Settlement =
  | { step: "link"; entryId: string; note?: string }
  | { step: "match"; entryId: string; txnDate: string }
  | { step: "fail"; failure: PostFailure; note?: string }
  | { step: "settle"; outcome: "needs_finance" | "queued"; state: "NEEDS_FINANCE" | "AMBIGUOUS" | "UNBOOKED"; note?: string; flag?: string }
  | { step: "release" };

/**
 * What a post does with its expense once QuickBooks has answered. `date` is the date of the entry
 * the post built, `afterSwitchOn` whether the expense was submitted after posting switched on, and
 * `closeRead` whether the books closing date was read.
 */
export function settlement(result: PostResult, { date, afterSwitchOn, closeRead }: { date: string; afterSwitchOn: boolean; closeRead: boolean }): Settlement {
  switch (result.kind) {
    case "lookup":
      if (result.own.kind === "own") return { step: "link", entryId: result.own.entry.Id, note: "the app had already booked this expense" };
      if (result.own.kind === "failed") return { step: "fail", failure: result.own.failure, note: result.own.note };
      return { step: "settle", outcome: "needs_finance", state: "NEEDS_FINANCE", note: result.own.note };
    case "created":
      return { step: "link", entryId: result.id };
    case "found":
      return result.via === "key" ? { step: "link", entryId: result.id } : { step: "match", entryId: result.id, txnDate: result.txnDate };
    case "ambiguous":
      return { step: "settle", outcome: "queued", state: "AMBIGUOUS", note: `candidates: ${result.ids.join(", ")}` };
    case "closed":
      return {
        step: "settle",
        outcome: "queued",
        state: "UNBOOKED",
        note: `dated ${date}, on or before the books closing date`,
        // Submitted after switch-on yet dated in closed books: finance is told on the expense too.
        ...(afterSwitchOn && { flag: `submitted after QuickBooks posting switched on, but dated ${date}, in closed books` }),
      };
    case "needs-finance":
      return closeRead ? { step: "settle", outcome: "queued", state: "UNBOOKED" } : { step: "release" };
    case "failed":
      return { step: "fail", failure: result };
  }
}

/** What finance reads when the entry a post would link or match is held by another record. */
export function alreadyClaimedNote(entity: ExpenseQbTxnEntity, entryId: string): string {
  return `QuickBooks ${entity} ${entryId} is already claimed by another expense or line`;
}
