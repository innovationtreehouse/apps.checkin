import { dollarsToCentsOrNull } from "@checkin/money";

export const PRICE_INVALID = "A price must be a dollar amount of $0 or more.";
export const PROGRAM_PRICE_REQUIRED = "Set the new program's price, or mark it free.";
export const PROGRAM_FREE_WITH_PRICE = "A free program has no price. Clear the prices or untick Free.";

/** Cents for a sent price: undefined when not sent, null when cleared, NaN when it is not a price. */
export function parsePrice(sent: unknown): number | null | undefined {
    if (sent === undefined) return undefined;
    if (sent === null || sent === "") return null;
    const cents = dollarsToCentsOrNull(String(sent));
    return cents === null || cents < 0 ? NaN : cents;
}

/**
 * The refusal for a new program's price, or null. Prices are as parsePrice reads
 * them, NaN included. A program with both prices null reads as free, so a create,
 * a copy and a next run each state Free or set every price their audience pays.
 */
export function programPriceRefusal(price: { free: unknown; orgMemberCents: number | null; nonOrgMemberCents: number | null; orgMemberOnly: boolean }): string | null {
    if (Number.isNaN(price.orgMemberCents) || Number.isNaN(price.nonOrgMemberCents)) return PRICE_INVALID;
    if (price.free === true) {
        return price.orgMemberCents == null && price.nonOrgMemberCents == null ? null : PROGRAM_FREE_WITH_PRICE;
    }
    if (price.orgMemberCents == null) return PROGRAM_PRICE_REQUIRED;
    if (!price.orgMemberOnly && price.nonOrgMemberCents == null) return PROGRAM_PRICE_REQUIRED;
    return null;
}
