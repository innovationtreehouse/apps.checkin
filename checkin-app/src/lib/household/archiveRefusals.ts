/** The archive refusals a page can know before asking. No database import, so the household page and the server share them. */

export const OWN_HOUSEHOLD_ARCHIVE_REFUSAL = "You cannot archive your own household — someone outside your household must.";

/** Why a household with this membership status cannot be archived, or null. */
export function membershipArchiveRefusal(status: string | null | undefined): string | null {
    if (status === "DENIED") return "A denied household cannot be archived.";
    if (status === "ACTIVE") return "This household has a current Treehouse membership. Revoke it before archiving the household.";
    return null;
}
