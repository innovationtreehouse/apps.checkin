import { type AgeWrite, changesAge, leavesAgeUnknown } from "@/lib/person/adultDob";

export type AgeEditRefusal = "age_required" | "lead_only";

/**
 * Why one save may not write `age` over the age on file, or null when it may. An age that
 * doesn't change is never refused. A caller who must look up whether the editor sets ages can
 * pass false, and look it up only when the answer is `lead_only`.
 */
export function ageEditRefusal(
    age: AgeWrite,
    onFile: { dateOfBirth: Date | null; isDeclaredAdult: boolean | null } | null | undefined,
    maySetAges: boolean,
): AgeEditRefusal | null {
    if (!changesAge(age, onFile)) return null;
    if (leavesAgeUnknown(age, onFile)) return "age_required";
    return maySetAges ? null : "lead_only";
}
