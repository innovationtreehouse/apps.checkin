/** Why the Board's grant control is refused; the server throws these and the households page shows them on the disabled control. */

export function renewalProductMissingMessage(yearLabel: string): string {
    return `No membership product is set for ${yearLabel}, so the family couldn't pay. Set it in membership settings before opening a renewal.`;
}

/** The household left the status the Board saw before its grant landed. */
export const HOUSEHOLD_CHANGED = "This household changed while you were deciding. Reload and check it again.";

export const HOUSEHOLD_DENIED = "This household is denied. Restore it before granting membership.";

/** A household holding a staff account is not a member family. */
export const STAFF_HOUSEHOLD = "Staff households can't be granted membership.";

export const BLOCKED_APPLICATION = "This household has a blocked application. Reset or override it before granting membership.";

/** The page asked to open an application or renewal for a year other than the one that opens now. */
export function openingYearChangedMessage(yearLabel: string): string {
    return `An application opened now is for ${yearLabel}, not the year you chose. Reload the page and check the year.`;
}

/** The year stopped standing completed after the page offered to reactivate it. */
export function notReactivatableMessage(yearLabel: string): string {
    return `This household can't be reactivated for ${yearLabel}: its payment was returned or its background check no longer stands. Reload to open an application instead.`;
}

/** An in-flight application that isn't at PENDING_PAYMENT can't be granted. */
export function applicationStepRefusal(step: string): string {
    if (step === "PENDING_BG_CLEARANCE") return "This application is already paid and is waiting for its background check.";
    return `The household's application is at ${step}; it can be granted once it reaches payment.`;
}
