import type { MembershipLine } from "@/lib/membership/payment";
import type { MirrorOrder } from "@/lib/shopifyRead/client";
import { isPaid, isReversed } from "../orderStatus";
import { MEMBERSHIP_ATTR_UNREADABLE, membershipProcessMissing, membershipSeveralPending } from "./exceptions";

export const NO_MEMBERSHIP_ITEM = "The order is tied to a membership application but carries no membership product.";
export const REVERSED_BEFORE_MEMBERSHIP = "The order was refunded, cancelled or disputed before the membership activated.";

/** What the Board reads on a paid membership order no application claims. */
export const MEMBERSHIP_BOUGHT_OUTSIDE_APP =
    "The order bought a membership, but it names no application, and the app found none awaiting payment for the buyer's email. Nobody was activated. If you know the family, have them apply in the app if they haven't, then grant them the year on the Households page with this order as the reason. Otherwise refund the membership in the store.";

/**
 * The explanation the membership pass writes on an order it can tie to no application, when a
 * problem's reason starts with one; null otherwise. A reason may go on to explain the order's
 * programs, and a program's name may hold a "#12" of its own, so only the leading ids count.
 */
export function membershipExplanationIn(reason: string | null | undefined): string | null {
    if (!reason) return null;
    const ids = [...reason.matchAll(/#(-?\d+)/g)].map((m) => Number(m[1]));
    const explanations = [
        MEMBERSHIP_BOUGHT_OUTSIDE_APP,
        MEMBERSHIP_ATTR_UNREADABLE,
        membershipProcessMissing(ids[0]),
        ...ids.map((_, i) => membershipSeveralPending(ids.slice(0, i + 1))),
    ];
    return explanations.find((e) => reason.startsWith(e)) ?? null;
}

/**
 * True when a problem's reason is a membership explanation and nothing more. Such a problem
 * covers the order's membership, never its program seats; a reason that goes on to explain
 * the programs covers both.
 */
export function coversMembershipOnly(reason: string | null | undefined): boolean {
    return !!reason && membershipExplanationIn(reason) === reason;
}

/** How an application's membership year was already settled when another payment arrived. */
export type SettledBy = "store" | "certified" | "granted";

/** What the Board reads on a duplicate membership payment, per way the year was settled. */
export const DUPLICATE_MEMBERSHIP_WORDING: Record<SettledBy, string> = {
    store: "the household paid twice in the store for the same year: a refund may be needed",
    certified: "the household paid after its payment plan was approved: a refund may be needed",
    granted: "the household paid after the Board granted the year: a refund may be needed",
};

/**
 * The stored evidence of a duplicate membership payment, per way the year was settled.
 * A resolved row reopens when its evidence changes, so these strings stay fixed while
 * the wording the Board reads changes.
 */
export const DUPLICATE_MEMBERSHIP_EVIDENCE: Record<SettledBy, string> = {
    store: "the household paid twice in the store for the same year: a refund may be needed",
    certified: "the household paid after the Board certified a plan: a refund may be needed",
    granted: "the household paid after the Board granted the year: a refund may be needed",
};

/** The way the year was settled, from the application's recorded payment; null when it was never paid. */
export function settledByFrom(
    process: { paidAt: Date | null; shopifyOrderId: string | null; manualPaymentById: number | null },
    granted: boolean,
): SettledBy | null {
    if (!process.paidAt) return null;
    if (process.shopifyOrderId) return "store";
    if (process.manualPaymentById === null) return null;
    return granted ? "granted" : "certified";
}

/** The order's membership line, or null when no line's variant sells a membership year. */
export function findMembershipLine(years: Map<string, number | null>, lineVariantIds: string[]): MembershipLine | null {
    const variantId = lineVariantIds.find((v) => years.has(v));
    return variantId === undefined ? null : { appliesToYear: years.get(variantId) ?? null };
}

export const VOLUNTEER_CODE_UNENTITLED = "The order used the volunteer discount code, but the household is not a volunteer family.";

/**
 * Volunteer-coupon entitlement check. Shopify owns the discount ARITHMETIC
 * (membership orders are never amount-gated); checkin owns the POLICY that
 * only volunteer households may use the volunteer-rate code. The variant gate
 * doesn't flag couponed orders by amount, so without this check a non-volunteer
 * family redeeming the volunteer code would activate cleanly with no flag.
 *
 * True iff the order's mirrored coupon list carries the board-configured volunteer
 * code (BoardSettings.volunteerFamilyDiscountCode — the same code the checkout link
 * appends for volunteer households) while the membership is NOT volunteer. Compared
 * case-insensitively (Shopify codes are). An EMPTY discountCodes list is never
 * evidence of anything — rows synced before code mirroring hold none — so only a
 * non-empty list can flag. Other codes (promos) are Shopify's business, not ours.
 */
export function usesVolunteerCodeUnentitled(order: MirrorOrder, volunteerCode: string | null | undefined, isVolunteerFamily: boolean): boolean {
    if (isVolunteerFamily || !volunteerCode) return false;
    const vc = volunteerCode.trim().toUpperCase();
    if (!vc) return false;
    return order.discountCodes.some((c) => c.trim().toUpperCase() === vc);
}

export type MembershipOrderVerdict =
    | { outcome: "ignore" | "nothing_due" | "reversed" | "check_item" }
    | { outcome: "denied"; householdId: number };

/**
 * What a store order does to the application it is matched to. `awaiting` is whether
 * the application still takes a payment. `household` is its membership, which only a
 * paid order on an application not awaiting payment is judged on.
 */
export function judgeMembershipOrder(
    order: MirrorOrder,
    awaiting: boolean,
    household: { status: string; householdId: number } | null,
): MembershipOrderVerdict {
    if (!awaiting) {
        if (!isPaid(order)) return { outcome: "ignore" };
        if (household?.status === "DENIED") return { outcome: "denied", householdId: household.householdId };
        return { outcome: "nothing_due" };
    }
    if (isReversed(order)) return { outcome: "reversed" };
    return { outcome: isPaid(order) ? "check_item" : "ignore" };
}
