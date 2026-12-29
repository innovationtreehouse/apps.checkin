/**
 * The board's background-check recheck window (`BoardSettings.bgRecheckMonths`).
 * 0 — the column default — and a missing settings row both mean the board has not
 * set it. While it is unset every background check counts as already expired, in
 * every reader: renewal, intake, supervision.
 */
export function isRecheckPolicySet(recheckMonths: number | null | undefined): recheckMonths is number {
    return recheckMonths != null && recheckMonths > 0;
}

/**
 * What is wrong with a recheck window someone is saving, or undefined when it is a whole number
 * of months above 0. Takes the settings page's text or the route's number.
 */
export function recheckMonthsError(value: unknown): string | undefined {
    const months = typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
    if (typeof months === "number" && Number.isInteger(months) && isRecheckPolicySet(months)) return undefined;
    return "Enter a whole number of months above 0.";
}
