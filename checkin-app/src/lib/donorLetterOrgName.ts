/** The longest organization name Settings → Email accepts for donor letters. */
export const DONOR_LETTER_ORG_NAME_MAX_LEN = 120;

/** The name as stored: one line with single spaces, or null when blank. */
export function normalizeDonorLetterOrgName(raw: string | null | undefined): string | null {
    return raw?.trim().replace(/\s+/g, " ") || null;
}
