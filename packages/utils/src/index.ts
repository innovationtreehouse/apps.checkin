/**
 * Reads a request body of at most `cap` bytes. An over-cap declared length is refused before
 * any read; otherwise reading stops (and the stream is cancelled) as soon as the total passes
 * the cap. A body already held as bytes (node-fetch's Request keeps a string body as a Buffer)
 * is measured as one chunk. `tooLarge` builds the error each caller throws.
 */
export async function readCapped(
  body: AsyncIterable<Uint8Array> | Uint8Array | null,
  declaredLength: string | null,
  cap: number,
  tooLarge: () => Error,
): Promise<Uint8Array<ArrayBuffer>[]> {
  const declared = Number(declaredLength);
  if (declaredLength !== null && Number.isFinite(declared) && declared > cap) throw tooLarge();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  // isView, not instanceof: a Buffer from another realm (a Jest VM) is still a byte view.
  const parts = ArrayBuffer.isView(body) ? [body] : (body ?? []);
  for await (const value of parts) {
    total += value.byteLength;
    if (total > cap) throw tooLarge();
    chunks.push(new Uint8Array(value));
  }
  return chunks;
}

/**
 * Strips credentials and personal data from error text before it leaves a
 * service (log lines, stored run errors, alert emails): connection-string
 * passwords, URLs carrying a query string, email addresses, auth headers,
 * key=value and NAME_SECRET=value assignments, JSON fields named like secrets,
 * provider token prefixes, and long opaque strings that look like keys.
 * Each run-matching pattern starts only at the start of its run (lookbehind),
 * and the JSON-key pattern tests the key in an atomic lookahead, so every
 * pattern scans in linear time.
 */
const PATTERNS: [RegExp, string][] = [
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]+@/gi, "$1[redacted]@"],
  [/\bhttps?:\/\/[^\s"'<>]*\?[^\s"'<>]*/gi, "[url]"],
  [/(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]"],
  [/\b(bearer|basic|zoho-oauthtoken)\s+[^\s"',]+/gi, "$1 [redacted]"],
  [/("(?=[^"]*(?:secret|token|password|passwd|api[_-]?key|private[_-]?key))[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[redacted]"'],
  [/\b([A-Z][A-Z0-9_]*_(?:SECRET|TOKEN|KEY|PASSWORD|PASS|PWD))=[^\s"',&}]+/g, "$1=[redacted]"],
  [/\b(x-shopify-access-token|authorization|access_token|refresh_token|client_secret|api[_-]?key|token|secret|password)(["']?\s*[:=]\s*["']?)[^\s"',&}]+/gi, "$1$2[redacted]"],
  [/\b(shpat|shpss|shpca|shppa|re|sk|pk)_[A-Za-z0-9_]{8,}/g, "[redacted]"],
  // Mixed letters and digits, so long snake_case identifiers survive.
  [/(?<![A-Za-z0-9+_-])(?=[A-Za-z_-]*\d)(?=[\d_-]*[A-Za-z])[A-Za-z0-9+_-]{32,}={0,2}/g, "[redacted]"],
];

// Bounds the size of a redacted message; the patterns are linear, so this caps
// output length rather than guarding against backtracking.
export const REDACT_MAX_CHARS = 8192;

export function redactSecrets(text: string, maxChars = REDACT_MAX_CHARS): string {
  const capped = text.length > maxChars
    ? `${text.slice(0, maxChars)}…[truncated ${text.length - maxChars} chars]`
    : text;
  return PATTERNS.reduce((s, [re, sub]) => s.replace(re, sub), capped);
}
