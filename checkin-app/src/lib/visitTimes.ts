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

export type VisitFormErrors = { arrivedAt?: string; departedAt?: string };

/** How far ahead a person's own manual entry may be: clock drift, and the minute it takes to fill in the form. */
export const SELF_ENTRY_SKEW_MS = 5 * 60_000;

/** The moment a checked visit time is recorded as: one the skew let through counts as now. */
export function recordedVisitTime(input: string, now: Date): Date {
  return new Date(Math.min(new Date(input).getTime(), now.getTime()));
}

/** What is wrong with each time of a visit that must have both, for the forms and the routes that
 * add one. A time up to `skewMs` ahead of `now` is judged as now; by default none is allowed. */
export function visitFormErrors(
  arrivedAt: string | null | undefined,
  departedAt: string | null | undefined,
  now: Date,
  { skewMs = 0 }: { skewMs?: number } = {},
): VisitFormErrors {
  const errors: VisitFormErrors = {};
  const latest = new Date(now.getTime() + skewMs);
  if (!arrivedAt) {
    errors.arrivedAt = "Arrival time is required";
  } else {
    const arrival = parseVisitTime(arrivedAt, "arrival", latest);
    if (!arrival.ok) errors.arrivedAt = arrival.error;
  }
  if (!departedAt) {
    errors.departedAt = "Departure time is required.";
  } else {
    const departure = parseVisitTime(departedAt, "departure", latest);
    if (!departure.ok) errors.departedAt = departure.error;
  }
  if (arrivedAt && departedAt && !errors.arrivedAt && !errors.departedAt) {
    errors.departedAt = visitSpanError(recordedVisitTime(arrivedAt, now), recordedVisitTime(departedAt, now));
  }
  return errors;
}

/** `visitFormErrors` for an edit. Nothing while both times are still the stored ones: the server answers that save.
 * The server accepted a stored time, so a clock behind one still in the form is slow, and that time stands in for now. */
export function visitEditErrors(
  stored: { arrivedAt?: string | null; departedAt?: string | null },
  arrivedAt: string,
  departedAt: string,
  now: Date,
): VisitFormErrors {
  if (arrivedAt === stored.arrivedAt && departedAt === stored.departedAt) return {};
  const kept = arrivedAt === stored.arrivedAt ? arrivedAt : departedAt === stored.departedAt ? departedAt : "";
  const latest = kept ? new Date(Math.max(now.getTime(), new Date(kept).getTime())) : now;
  return visitFormErrors(arrivedAt, departedAt, latest);
}

/** Edit forms use minute-precision datetime-local inputs, so a submitted time
 * inside the stored time's minute is the untouched field echoed back, not an edit. */
export function isUnchangedTime(submitted: Date, stored: Date | null): boolean {
  return stored !== null && Math.floor(submitted.getTime() / 60000) === Math.floor(stored.getTime() / 60000);
}

/** Why a reconciliation path refuses a visit still open: only the kiosk or the 11 PM close ends one. */
export const OPEN_VISIT_REFUSAL = "This person is still checked in. They badge out at the kiosk, or the 11 PM close ends the visit.";

/** Why staff may not add, correct, remove or restore a visit of their own or of someone in their household. */
export const OWN_HOUSEHOLD_VISIT_REFUSAL =
  "You cannot change visits for yourself or your own household here. Use My Visits: you can fix your own there, and a household lead can fix a household member's. Or ask a Board member outside your household.";
