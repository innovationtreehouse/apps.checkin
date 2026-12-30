import { nameWrite } from "@/lib/person/name";

/** One person's row on an intake form, as typed or as sent. */
export interface IntakeRow {
  id?: number;
  name?: string | null;
  email?: string | null;
  dob?: string | null;
  over25?: boolean;
  allergies?: string | null;
}

const isFilled = (v: unknown): boolean => typeof v === "string" && v.trim() !== "";

/**
 * Why a row can't be saved as it stands: it has details but no name. Null for a named row and for
 * a wholly empty one. A row with an `id` is someone on file, so it is never empty.
 */
export function intakeRowProblem(row: IntakeRow): "name_required" | null {
  if (nameWrite(row.name) !== undefined) return null;
  const hasDetails = !!row.id || !!row.over25 || isFilled(row.email) || isFilled(row.dob) || isFilled(row.allergies);
  return hasDetails ? "name_required" : null;
}
