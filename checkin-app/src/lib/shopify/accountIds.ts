/**
 * The person ids in a Shopify order's CheckMeIn_Account_ID attribute, a comma-joined
 * list. Each piece is trimmed and read with parseInt, so "12abc" gives 12; pieces that
 * read as no number are dropped. Duplicates and order are kept.
 */
export function parseCheckinAccountIds(raw: string): number[] {
    return raw.split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n));
}
