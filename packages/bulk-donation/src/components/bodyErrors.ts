import type { ZodType } from "zod";

export type BodyErrors = Record<string, string | undefined>;

/**
 * What to fix, keyed by each refused field's path in the body ("lines.1.quantity"), or null when the
 * schema accepts it. `words` leaves out a list's positions ("lines.quantity"), and may name one kind
 * of refusal ("lines:custom"). A refusal it has no words for lands under "form", in the schema's own.
 */
export function bodyErrors(schema: ZodType, body: unknown, words: Record<string, string>): BodyErrors | null {
  const parsed = schema.safeParse(body);
  if (parsed.success) return null;
  const errors: BodyErrors = {};
  for (const issue of parsed.error.issues) {
    const field = issue.path.filter((part) => typeof part === "string").join(".");
    const text = words[`${field}:${issue.code}`] ?? words[field];
    errors[text ? issue.path.join(".") : "form"] ??= text ?? issue.message;
  }
  return errors;
}
