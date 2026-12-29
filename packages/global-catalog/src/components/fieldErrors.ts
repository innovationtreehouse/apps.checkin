import type { ZodType } from "zod";

export type FieldErrors = Record<string, string | undefined>;

/** The form's own words for each field the schema refuses, or null when it accepts the body. */
export function fieldErrors(schema: ZodType, body: unknown, words: Record<string, string>): FieldErrors | null {
  const parsed = schema.safeParse(body);
  if (parsed.success) return null;
  const refused = new Set(parsed.error.issues.map((issue) => String(issue.path[0])));
  return Object.fromEntries(Object.entries(words).filter(([field]) => refused.has(field)));
}
