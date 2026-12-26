import type { AgeToCome } from "@/generated/prisma/client";
import { calculateAge, isYouth } from "@/lib/time";

/**
 * What every age decision reads of a person. `ageToCome` is the age group staff recorded while
 * the exact age is owed; a date of birth or an over-25 declaration outranks it. It is required
 * so that a query which forgets to select it fails to compile.
 */
export type AgeFacts = {
  dateOfBirth: Date | string | null;
  isDeclaredAdult?: boolean | null;
  ageToCome: AgeToCome | null | undefined;
};

/** A household member with no age on file, and the age group staff recorded for them, if any. */
export type PersonOwingAge = { id: number; name: string; ageToCome: AgeToCome | null };

/** An age a household lead must give before opening any page. */
export type OwedAge = PersonOwingAge & { ageToCome: AgeToCome };

/**
 * Whether we KNOW this person is an adult: declared over 25, 18+ by DOB, or recorded by
 * staff as an adult whose exact age is to come.
 * Fails closed — an unknown age is not an adult — because every caller is a gate
 * where "can't prove adult" must refuse rather than admit.
 *
 * A declared adult is trusted whoever set the flag, including the member
 * themselves: the rules take an unverified self-declaration as a
 * risk knowingly accepted.
 */
export function isKnownAdult(person: AgeFacts, today: Date): boolean {
  // A real DOB outranks the flag, as in checkProgramAge: the flag exists to stand
  // in for a missing DOB, not to contradict one on file.
  return person.dateOfBirth ? !isYouth(person.dateOfBirth, today) : !!person.isDeclaredAdult || person.ageToCome === "ADULT";
}

/**
 * Whether this person is under 18: by DOB, or recorded by staff as a child whose birthdate is
 * to come. A person with no age fact at all resolves to `unknownIs`, as in {@link isYouth}.
 */
export function isYouthPerson(person: AgeFacts, today: Date, opts?: { unknownIs?: "youth" | "adult" }): boolean {
  const band = ageBand(person, today);
  return band === "unknown" ? opts?.unknownIs === "youth" : band === "youth";
}

/**
 * The Prisma filter for a person with neither a birth date nor an over-25 declaration: the
 * negation of {@link hasKnownAge}. Someone whose age is to come still owes it, so they match.
 */
export const NO_AGE_ON_FILE = { dateOfBirth: null, isDeclaredAdult: false } as const;

/**
 * Whether the record carries an age: a DOB, or the "over 25" declaration. False while the age
 * is to come. Decides no age; ask {@link ageBand} whether someone's age group is known.
 */
export function hasKnownAge(person: { dateOfBirth: Date | string | null; isDeclaredAdult?: boolean | null }): boolean {
  return !!person.dateOfBirth || !!person.isDeclaredAdult;
}

/**
 * The three age states the youth rules act on, as one value so an impossible
 * pair can't be represented. Only `adult` sees payment status, obligations and
 * pay actions. A `youth` is told a household lead must act; an `unknown` age is
 * sent to the intake panel to add a DOB (or "over 25"), which settles the band.
 * An age to come is already settled as `adult` or `youth`.
 */
export type AgeBand = "adult" | "youth" | "unknown";

export function ageBand(person: AgeFacts, today: Date): AgeBand {
  if (isKnownAdult(person, today)) return "adult";
  return person.dateOfBirth || person.ageToCome === "CHILD" ? "youth" : "unknown";
}

/**
 * Single source of truth for "can this person enroll in this age-gated program".
 * Shared by the client member-select (enrollBlock) and the server enroll route
 * so a declared adult ("I am over 25") is treated the same in both places.
 *
 * A declared adult has no DOB on file but is known to be over 25. That's enough
 * to satisfy a youth minimum (e.g. "16 and up") and there's no youth maximum
 * they'd fall under — so they're eligible unless the program sets a finite
 * maxAge (a youth cap an over-25 adult can't be inside) or a minimum above 25
 * (which "over 25" alone can't guarantee).
 *
 * An age to come says only 18 or over, or under 18. Bounds that this alone settles are
 * judged; any other bound needs the exact age first.
 */

export type AgeReason = "dob" | "age";

export type ProgramAgeResult =
  | { ok: true }
  | { ok: false; reason: AgeReason; label: "DOB missing" | "Exact age needed" | "Too young" | "Too old" | "Adult" };

/** Judges the age range `low`..`high` (null: open) against the program's bounds. */
function checkAgeGroup(low: number, high: number | null, minAge: number | null, maxAge: number | null): ProgramAgeResult {
  if (minAge !== null && high !== null && high < minAge) return { ok: false, reason: "age", label: "Too young" };
  if (maxAge !== null && low > maxAge) return { ok: false, reason: "age", label: "Too old" };
  const fits = (minAge === null || low >= minAge) && (maxAge === null || (high !== null && high <= maxAge));
  return fits ? { ok: true } : { ok: false, reason: "dob", label: "Exact age needed" };
}

export function checkProgramAge(
  person: AgeFacts,
  program: { minAge: number | null; maxAge: number | null; asOf: Date | string },
): ProgramAgeResult {
  const { minAge, maxAge } = program;
  if (minAge === null && maxAge === null) return { ok: true };

  if (!person.dateOfBirth) {
    if (person.isDeclaredAdult) {
      const minOk = minAge === null || minAge <= 25;
      const maxOk = maxAge === null;
      return minOk && maxOk ? { ok: true } : { ok: false, reason: "age", label: "Adult" };
    }
    if (person.ageToCome === "ADULT") return checkAgeGroup(18, null, minAge, maxAge);
    if (person.ageToCome === "CHILD") return checkAgeGroup(0, 17, minAge, maxAge);
    return { ok: false, reason: "dob", label: "DOB missing" };
  }

  const age = calculateAge(person.dateOfBirth, program.asOf);
  if (minAge !== null && age < minAge) return { ok: false, reason: "age", label: "Too young" };
  if (maxAge !== null && age > maxAge) return { ok: false, reason: "age", label: "Too old" };
  return { ok: true };
}

// Policy: Sponsored Program Policy, Art. IV — a program leader is at least 23.
export const LEADER_MIN_AGE = 23;

/**
 * Whether this person is eligible to be a program leader by age. Fails closed:
 * unknown DOB without isDeclaredAdult is not old enough, and neither is an adult whose
 * exact age is to come, who may be 18.
 */
export function isLeaderAgeEligible(person: { dateOfBirth: Date | string | null; isDeclaredAdult?: boolean | null }, today: Date): boolean {
  if (person.dateOfBirth) return calculateAge(person.dateOfBirth, today) >= LEADER_MIN_AGE;
  return !!person.isDeclaredAdult;
}

/**
 * DB-level date threshold for the leader-picker query: born on or before this
 * date ⇒ 23 or older on `today`, the org's calendar day. The isDeclaredAdult OR leg covers null-DOB adults
 * (flag means "marked 25+" which clears 23).
 */
export function leaderAgeCutoff(today: Date): Date {
  const d = new Date(today);
  d.setUTCFullYear(d.getUTCFullYear() - LEADER_MIN_AGE);
  return d;
}

/**
 * Highest age a program may target. Anyone older falls into the "over 25"
 * bucket (a single radio, no exact age recorded — see Person.isDeclaredAdult),
 * so 26+ is not a real age to gate on. minAge/maxAge must stay <= this. This is
 * exactly why a declared adult clears any youth minimum in checkProgramAge.
 */
export const MAX_PROGRAM_AGE = 25;

const isAgeBound = (v: unknown): v is number | null | undefined =>
  v == null || (typeof v === "number" && Number.isInteger(v));

/**
 * Validate a program's age bounds. Returns an error message for the caller to
 * pass to apiError(400), or null when valid. Shared by every write path
 * (create, PATCH, settings) so the 25+ ceiling can't be bypassed via one route.
 */
export function validateProgramAgeBounds(minAge?: unknown, maxAge?: unknown): string | null {
  if (!isAgeBound(minAge)) return "minAge must be a whole number";
  if (!isAgeBound(maxAge)) return "maxAge must be a whole number";
  if (minAge != null && minAge < 0) return "minAge cannot be negative";
  if (maxAge != null && maxAge < 0) return "maxAge cannot be negative";
  if (minAge != null && minAge > MAX_PROGRAM_AGE) return `minAge cannot exceed ${MAX_PROGRAM_AGE}`;
  if (maxAge != null && maxAge > MAX_PROGRAM_AGE) return `maxAge cannot exceed ${MAX_PROGRAM_AGE}`;
  if (minAge != null && maxAge != null && minAge > maxAge) return "minAge cannot exceed maxAge";
  return null;
}
