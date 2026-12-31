import { calculateAge, isYouth, parseDateOnly } from "@/lib/time";
import type { AgeToCome } from "@/generated/prisma/client";
import { type AgeFacts, hasKnownAge, MAX_PROGRAM_AGE } from "@/lib/programAge";

export const UNDER_18_DECLARATION_REFUSAL =
  "This person's date of birth on file shows they are under 18, so they can't be declared over 25. If the date is wrong, enter the correct one.";

export const CHILD_DECLARATION_REFUSAL =
  "This person is recorded as a child, so they can't be declared over 25. Enter their date of birth instead.";

/**
 * Why one request may not declare the person over 25, or null when it may: it would blank a
 * stored under-18 date, or it names someone recorded as a child whose birthdate is to come.
 */
export function over25Refusal(
  dob: Date | string | null | undefined,
  over25: boolean | undefined,
  onFile: AgeFacts | null | undefined,
  today: Date,
): string | null {
  if (!over25 || !onFile) return null;
  if (!hasKnownAge(onFile) && onFile.ageToCome === "CHILD") return dob ? null : CHILD_DECLARATION_REFUSAL;
  return (dob === null || dob === "") && isYouth(onFile.dateOfBirth, today) ? UNDER_18_DECLARATION_REFUSAL : null;
}

/** A submitted date of birth that doesn't read as a date; routes answer 400 with its message. */
export class InvalidDobError extends Error {
  constructor() {
    super("Enter the date of birth as a date.");
  }
}

/** The age columns one save writes; an absent key leaves that column alone. */
export type AgeWrite = { dateOfBirth?: Date | null; isDeclaredAdult?: boolean; ageToCome?: AgeToCome | null };

/**
 * The Person fields to write for a submitted date of birth and over-25 declaration,
 * so we never store a date of birth for someone over the program-age ceiling.
 *
 * No age-gated program can target anyone over MAX_PROGRAM_AGE (25), so an exact
 * DoB for a 26+ person is dead weight on the most-sensitive field we hold. Strip
 * it and set isDeclaredAdult instead, so age gates, the people picker and the
 * household UI still classify them as an adult (all already honor the flag).
 *
 * Rules, where `undefined` always means "not submitted, leave the field alone":
 *   - DoB implies age > 25   -> clear the date, set isDeclaredAdult = true
 *   - DoB implies age <= 25  -> keep the date, set isDeclaredAdult = false
 *                               (a real sub-26 DoB is authoritative, supersedes over25)
 *   - empty / null DoB       -> clear the date; over25, if submitted, sets the flag
 *   - undefined DoB          -> keep the date; over25, if submitted, sets the flag,
 *                               unless `dobOnFile` holds a date, which displaces it
 *
 * An age given either way also clears `ageToCome`, the age group staff recorded while it was owed.
 *
 * A form with no over-25 box omits over25, so saving someone's blank date there
 * keeps their declaration.
 *
 * Route EVERY interactive path that persists Person.dateOfBirth through this. The
 * nightly cron is the safety net for rows that slip past; this is the write-time
 * guard so they can't creep back.
 *
 * A DoB is a calendar date, so a date string is parsed through `parseDateOnly` —
 * this is the choke-point that owns the calendar-date convention for interactive
 * writes. Callers pass a bare "yyyy-MM-dd", never a timed string.
 * See docs/conventions.md, "A day is not a moment".
 */
export function normalizeAdultDob(
  dob: Date | string | null | undefined,
  today: Date,
  over25?: boolean,
  dobOnFile?: Date | null,
): AgeWrite {
  const declaration: AgeWrite = over25 === undefined ? {} : over25 ? { isDeclaredAdult: true, ageToCome: null } : { isDeclaredAdult: false };
  if (dob === undefined) return over25 && dobOnFile ? { isDeclaredAdult: false } : declaration;
  if (dob === null || dob === "") return { dateOfBirth: null, ...declaration };
  const d = typeof dob === "string" ? parseDateOnly(dob) : dob;
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) throw new InvalidDobError();
  if (calculateAge(d, today) > MAX_PROGRAM_AGE) return { dateOfBirth: null, isDeclaredAdult: true, ageToCome: null };
  return { dateOfBirth: d, isDeclaredAdult: false, ageToCome: null };
}

export const YOUTH_READ_ONLY_REFUSAL = "Youth profiles are read-only.";

export const AGE_LEAD_ONLY_REFUSAL =
  "Only a household lead can set or change a date of birth or over-25 declaration in this household.";

/** Shown to someone with no age on file who may not set it themselves ({@link mayDeclareAges}). */
export const ASK_LEAD_FOR_OWN_AGE = "Ask a household lead to add your date of birth";

/** Once a household has a lead, only a lead sets its members' ages, their own included. */
export function mayDeclareAges(callerId: number, leadIds: readonly number[]): boolean {
  return leadIds.length === 0 || leadIds.includes(callerId);
}

/** Whether writing `age` (from {@link normalizeAdultDob}) changes what is on file; a new person has nothing on file. */
export function changesAge(
  age: { dateOfBirth?: Date | null; isDeclaredAdult?: boolean },
  onFile?: { dateOfBirth: Date | null; isDeclaredAdult: boolean | null } | null,
): boolean {
  const dobChanged = age.dateOfBirth !== undefined
    && (age.dateOfBirth?.getTime() ?? null) !== (onFile?.dateOfBirth?.getTime() ?? null);
  const declarationChanged = age.isDeclaredAdult !== undefined && age.isDeclaredAdult !== !!onFile?.isDeclaredAdult;
  return dobChanged || declarationChanged;
}

export const AGE_REQUIRED_REFUSAL =
  "Enter a date of birth, or tick \"over 25\" for an adult. Everyone needs an age on file.";

/**
 * The age group a staff form sends in place of an age, when this form and caller may use
 * it; null otherwise, so the caller refuses.
 */
export function acceptedAgeToCome(value: unknown, allowed: readonly AgeToCome[]): AgeToCome | null {
  return allowed.find((group) => group === value) ?? null;
}

export const AGE_GROUP_CHOICE_REFUSAL = "Choose adult or child for the age group.";

export const AGE_GROUP_BOARD_ONLY_REFUSAL = "Only a board member can record a person's age group.";

export const AGE_ON_FILE_REFUSAL = "This person already has an age on file, so an age group can't be recorded for them.";

export const CHILD_LEADS_HOUSEHOLD_REFUSAL =
  "This person leads a household, so they can't be recorded as a child. Make someone else the lead first, or record them as an adult.";

/**
 * Why staff may not record `group` for someone already on file, or null when they may. A group
 * stands in only for an age still owed, and no child leads a household.
 */
export function ageGroupRefusal(
  group: AgeToCome,
  onFile: Pick<AgeFacts, "dateOfBirth" | "isDeclaredAdult"> & { isHouseholdLead: boolean },
): string | null {
  if (hasKnownAge(onFile)) return AGE_ON_FILE_REFUSAL;
  return group === "CHILD" && onFile.isHouseholdLead ? CHILD_LEADS_HOUSEHOLD_REFUSAL : null;
}

/** Whether writing `age` (from {@link normalizeAdultDob}) leaves the person with no age on file. */
export function leavesAgeUnknown(
  age: { dateOfBirth?: Date | null; isDeclaredAdult?: boolean },
  onFile?: { dateOfBirth: Date | null; isDeclaredAdult: boolean | null } | null,
): boolean {
  const dateOfBirth = age.dateOfBirth !== undefined ? age.dateOfBirth : (onFile?.dateOfBirth ?? null);
  const isDeclaredAdult = age.isDeclaredAdult ?? !!onFile?.isDeclaredAdult;
  return !hasKnownAge({ dateOfBirth, isDeclaredAdult });
}
