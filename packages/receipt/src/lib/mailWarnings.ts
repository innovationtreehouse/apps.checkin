// When held mail nobody acts on is discarded automatically, and how far ahead finance is warned of that
// and of a captured email whose stored copy expires before it is processed.
import { DAY_MS } from "./limits";

export const HELD_MAIL_DISCARD_AFTER_MS = 90 * DAY_MS;
export const MAIL_WARNING_MS = 10 * DAY_MS;

/** When a held item is discarded, counted from when it became held. */
export const heldMailDiscardAt = (heldAt: Date | string): Date => new Date(new Date(heldAt).getTime() + HELD_MAIL_DISCARD_AFTER_MS);

/** Held items whose discard falls within the warning window of `now`, oldest hold first. */
export function heldMailDueForDiscard<T extends { status: string; heldAt: Date | string | null }>(items: readonly T[], now = new Date()): (T & { discardAt: Date })[] {
  const by = now.getTime() + MAIL_WARNING_MS;
  return items
    .flatMap((i) => (i.status === "held" && i.heldAt !== null ? [{ ...i, discardAt: heldMailDiscardAt(i.heldAt) }] : []))
    .filter((i) => i.discardAt.getTime() < by)
    .sort((a, b) => a.discardAt.getTime() - b.discardAt.getTime());
}

const days = MAIL_WARNING_MS / DAY_MS;

/** The warning finance sees for `n` held items due for discard. */
export const heldMailDiscardLine = (n: number): string =>
  `${n} held ${n === 1 ? "item" : "items"} will be discarded in the next ${days} days`;

/** The warning finance sees for `n` captured emails whose stored copy expires before they are processed. */
export const unprocessedMailExpiryLine = (n: number): string =>
  `${n} mailed ${n === 1 ? "message" : "messages"} will expire unprocessed in the next ${days} days`;
