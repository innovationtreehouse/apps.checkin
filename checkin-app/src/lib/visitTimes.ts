import { parseDateOnly } from "@/lib/time";

export type VisitTimeResult = { ok: true; value: Date } | { ok: false; error: string };

/**
 * Parse a provided visit-time string (ISO / datetime-local). Rejects an invalid
 * date and a future time. `now` is injected so callers share one clock and tests
 * are deterministic. `field` selects the message wording.
 * Reject-not-clamp: unlike the manual self-entry endpoint there is NO 5-minute skew
 * and NO clamp — a future time on an edit is always a typo, so reject outright.
 */
export function parseVisitTime(
  input: string,
  field: "arrival" | "departure",
  now: Date,
): VisitTimeResult {
  const d = parseDateOnly(input);
  if (!d || isNaN(d.getTime())) {
    return { ok: false, error: `Invalid ${field} time` };
  }
  if (d.getTime() > now.getTime()) {
    const Cap = field === "arrival" ? "Arrival" : "Departure";
    return { ok: false, error: `${Cap} time cannot be in the future.` };
  }
  return { ok: true, value: d };
}

/** A departure must be strictly after its arrival (rejects zero-length too). */
export function departureAfterArrival(arrived: Date, departed: Date): boolean {
  return departed.getTime() > arrived.getTime();
}

/** A single visit can't span more than a day — a longer window is a missed
 * checkout or a typo, not a real visit. Applies only to closed visits. */
export const MAX_VISIT_MS = 24 * 60 * 60 * 1000;

/** Kiosk-vs-server clock skew a close absorbs on the arrival side. */
export const LATE_CLOSE_SKEW_MS = 2 * 60_000;

/** A nightly run this soon after the last one is a second run on the same night. */
export const SAME_NIGHT_MS = 12 * 60 * 60 * 1000;

export function withinMaxDuration(arrived: Date, departed: Date): boolean {
  return departed.getTime() - arrived.getTime() <= MAX_VISIT_MS;
}

/** What is wrong with a closed visit's arrival-to-departure span, or undefined when it is fine. */
export function visitSpanError(arrived: Date, departed: Date): string | undefined {
  if (!departureAfterArrival(arrived, departed)) return "Departure time must be after arrival time";
  if (!withinMaxDuration(arrived, departed)) return "A visit cannot be longer than 24 hours.";
  return undefined;
}

/** What is wrong with a departure given its arrival, both ISO instants, or undefined when either
 * is blank or unparsable or the pair is fine. Forms check "required" themselves. */
export function departureError(arrivedAt: string, departedAt: string): string | undefined {
  if (!arrivedAt || !departedAt) return undefined;
  const arrived = new Date(arrivedAt);
  const departed = new Date(departedAt);
  if (isNaN(arrived.getTime()) || isNaN(departed.getTime())) return undefined;
  return visitSpanError(arrived, departed);
}

/** Edit forms use minute-precision datetime-local inputs, so a submitted time
 * inside the stored time's minute is the untouched field echoed back, not an edit. */
export function isUnchangedTime(submitted: Date, stored: Date | null): boolean {
  return stored !== null && Math.floor(submitted.getTime() / 60000) === Math.floor(stored.getTime() / 60000);
}

/** Why a reconciliation path refuses a visit still open: only the kiosk or the 11 PM close ends one. */
export const OPEN_VISIT_REFUSAL = "This person is still checked in. They badge out at the kiosk, or the 11 PM close ends the visit.";
