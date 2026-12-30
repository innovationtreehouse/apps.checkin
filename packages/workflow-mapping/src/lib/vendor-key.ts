// Trailing words that name a company's legal form, not the company.
const LEGAL_SUFFIXES = new Set(["inc", "llc", "ltd", "co", "corp", "corporation", "company", "plc", "lp"]);

/**
 * The form a vendor name is matched on: lowercase, `&` read as "and", hyphens and slashes as
 * spaces, other punctuation dropped, trailing legal suffixes dropped. "Duke Energy, Inc." and
 * "DUKE ENERGY INC" both give "duke energy". A name of nothing but a suffix keeps it.
 */
export function vendorKeyOf(name: string): string {
  const words = name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[-/]/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .split(/\s+/)
    .filter(Boolean);
  while (words.length > 1 && LEGAL_SUFFIXES.has(words[words.length - 1])) words.pop();
  return words.join(" ");
}
