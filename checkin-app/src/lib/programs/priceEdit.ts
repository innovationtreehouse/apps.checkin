import { dollarsToCentsOrNull } from "@checkin/money";
import { isFreeProgram } from "@/lib/programs/freePlace";

type Prices = { orgMemberPriceCents: number | null; nonOrgMemberPriceCents: number | null };
type Priced = Prices & { orgMemberOnly: boolean };
type PricePatch = { orgMemberOnly?: boolean; orgMemberPrice?: unknown; nonOrgMemberPrice?: unknown };

export type PriceEdit = Prices & {
    memberPriceChanged: boolean;
    fullPriceChanged: boolean;
    /** This save opens a paid members-only program to everyone. */
    opensToEveryone: boolean;
    /** This save makes a paid program free. */
    becomesFree: boolean;
};

export type PriceEditResult =
    | { ok: true; edit: PriceEdit }
    | { ok: false; refusal: "invalid" | "forbidden"; message: string };

export const PRICES_BOARD_ONLY = "Forbidden: Only administrators can change program prices";
export const OPENING_BOARD_ONLY = "Only the Board can open a paid members-only program to everyone, because that needs a full price.";
export const OPENING_NEEDS_FULL_PRICE = "Enter a full price to open this program to everyone. Without one, non-members would pay the Treehouse Member price.";
export const PRICE_INVALID = "A price must be a dollar amount of $0 or more.";
export const priceLockedMessage = (held: number) =>
    `The price can't change because ${held} ${held === 1 ? "person already holds a place" : "people already hold places"} in this program, and every family pays the same price.`;

/** Cents for a sent price: undefined when not sent, null when cleared, NaN when it is not a price. */
function parsePrice(sent: unknown): number | null | undefined {
    if (sent === undefined) return undefined;
    if (sent === null || sent === "") return null;
    const cents = dollarsToCentsOrNull(String(sent));
    return cents === null || cents < 0 ? NaN : cents;
}

/**
 * The prices a save leaves, and what kind of change it is. A value equal to the
 * stored one is not a change. On a members-only program a new member price is
 * the full price too, because the store sells only at the full price.
 */
export function judgePriceEdit(current: Priced, patch: PricePatch, mayEditPrices: boolean): PriceEditResult {
    const sentMember = parsePrice(patch.orgMemberPrice);
    const sentFull = parsePrice(patch.nonOrgMemberPrice);
    if (Number.isNaN(sentMember) || Number.isNaN(sentFull)) return { ok: false, refusal: "invalid", message: PRICE_INVALID };

    const orgMemberOnly = patch.orgMemberOnly ?? current.orgMemberOnly;
    const orgMemberPriceCents = sentMember !== undefined ? sentMember : current.orgMemberPriceCents;
    const memberPriceChanged = orgMemberPriceCents !== current.orgMemberPriceCents;
    const fullSentAsNew = sentFull !== undefined && sentFull !== current.nonOrgMemberPriceCents;
    const nonOrgMemberPriceCents = fullSentAsNew ? sentFull
        : orgMemberOnly && memberPriceChanged ? orgMemberPriceCents
        : current.nonOrgMemberPriceCents;
    const fullPriceChanged = nonOrgMemberPriceCents !== current.nonOrgMemberPriceCents;
    if (!mayEditPrices && (memberPriceChanged || fullPriceChanged)) return { ok: false, refusal: "forbidden", message: PRICES_BOARD_ONLY };

    const prices = { orgMemberPriceCents, nonOrgMemberPriceCents };
    const wasPaid = !isFreeProgram(current);
    const isPaid = !isFreeProgram(prices);
    const opensToEveryone = current.orgMemberOnly && !orgMemberOnly && wasPaid && isPaid;
    if (opensToEveryone) {
        if (!mayEditPrices) return { ok: false, refusal: "forbidden", message: OPENING_BOARD_ONLY };
        if (!sentFull) return { ok: false, refusal: "invalid", message: OPENING_NEEDS_FULL_PRICE };
    }
    return { ok: true, edit: { ...prices, memberPriceChanged, fullPriceChanged, opensToEveryone, becomesFree: wasPaid && !isPaid } };
}

/** Whether a held place locks this change. Opening to everyone sets the full price even so; those places keep the price they were claimed at. */
export function heldPlacesLock(edit: PriceEdit): boolean {
    return edit.memberPriceChanged || (edit.fullPriceChanged && !edit.opensToEveryone);
}
