import { formatCents } from "@checkin/money";
import type { MirrorOrder } from "@/lib/shopifyRead/client";
import type { PaymentExceptionKind } from "../exceptions";
import { isFullyRefunded, isReversed } from "../orderStatus";
import { usesVolunteerCodeUnentitled, VOLUNTEER_CODE_UNENTITLED } from "./membership";

export function classifyReversal(o: MirrorOrder, disputed: boolean): PaymentExceptionKind | null {
    if (o.cancelledAt) return "CANCELLED";
    if (disputed) return "CHARGEBACK";
    if (isReversed(o)) return "REFUND";
    return null;
}

/** The same string for every reversal kind, so a further refund on a cancelled or disputed order still reads as new. */
export function reversalEvidence(o: MirrorOrder, disputes: number): string {
    return `refunded=${o.totalRefundedCents};disputes=${disputes};cancelled=${o.cancelledAt?.toISOString() ?? ""}`;
}

/** What the Board reads on a reversal; `o` is the mirror's order when the raiser has it. */
export function reversalReason(kind: PaymentExceptionKind, o?: MirrorOrder, disputes = 0): string {
    if (kind === "CANCELLED") return "Shopify shows the order cancelled after it paid for this.";
    if (kind === "CHARGEBACK") return `The buyer disputed the payment with their bank${disputes > 1 ? ` (${disputes} disputes)` : ""}.`;
    if (o && o.totalRefundedCents > 0) return `Shopify shows ${formatCents(o.totalRefundedCents)} refunded on the order after it paid for this.`;
    return "Shopify shows a refund on the order after it paid for this.";
}

/** Seats on `program`'s public variant among these lines. */
export function publicSeats(program: { shopifyVariantId: string | null }, lines: { variantId: string; quantity: number }[]): number {
    return lines.filter((l) => program.shopifyVariantId && l.variantId === program.shopifyVariantId).reduce((n, l) => n + l.quantity, 0);
}

/** The reason on a store refund the app could not record because the application's held step can't be read. */
export const HELD_STEP_UNKNOWN_REASON = "The store refunded this order, but the application's held step can't be read, so the refund was not recorded. The Board must record it once the step is fixed.";

/**
 * Paid and still waiting on its check, so it must not activate, or paid and owed a
 * refund: the Board hears at once.
 */
export function awaitsCheck(status: string): boolean {
    return status === "PENDING_BG_CLEARANCE" || status === "PENDING_BG_REVIEW" || status === "PENDING_REFUND";
}

/**
 * What a reversed membership payment means for its application. On a BLOCKED one a
 * full refund is the fix the Board asked for; anything else goes to the Board.
 */
export function membershipReversalVerdict(status: string, kind: PaymentExceptionKind, o: MirrorOrder): "EXPECTED" | "CRITICAL" | "RAISE" {
    if (status === "BLOCKED" && kind === "REFUND" && isFullyRefunded(o)) return "EXPECTED";
    return awaitsCheck(status) ? "CRITICAL" : "RAISE";
}

/** The steps whose paid order is also audited for a dropped membership item and an unentitled volunteer code. */
export const ITEM_AUDITED_STATUSES = new Set(["ACTIVE", "PENDING_BG_CLEARANCE", "PENDING_REFUND"]);

const MEMBERSHIP_LINE_DROPPED = "An edit took the membership product off this order after it paid for the membership.";

export type MembershipPaymentFinding = {
    kind: PaymentExceptionKind;
    verdict: "EXPECTED" | "CRITICAL" | "RAISE";
    evidence: string | undefined;
    reason: string;
};

/**
 * What is wrong with an order recorded as a membership's payment; null when nothing
 * is. A reversal wins over a dropped membership item, which wins over a volunteer code
 * the household may not use. The volunteer code is judged here too because an order the
 * webhook activated in real time never reaches the forward pass.
 */
export function judgeMembershipPayment(
    status: string, o: MirrorOrder, disputes: number | undefined,
    item: { membershipLineDropped: boolean; volunteerCode: string | null | undefined; isVolunteerFamily: boolean },
): MembershipPaymentFinding | null {
    const kind = classifyReversal(o, disputes !== undefined);
    if (kind) {
        return { kind, verdict: membershipReversalVerdict(status, kind, o), evidence: reversalEvidence(o, disputes ?? 0), reason: reversalReason(kind, o, disputes ?? 0) };
    }
    // Judged by item, never by total.
    if (item.membershipLineDropped) return { kind: "AMOUNT_MISMATCH", verdict: "RAISE", evidence: undefined, reason: MEMBERSHIP_LINE_DROPPED };
    if (ITEM_AUDITED_STATUSES.has(status) && usesVolunteerCodeUnentitled(o, item.volunteerCode, item.isVolunteerFamily)) {
        return { kind: "DISCOUNT_UNAUTHORIZED", verdict: "RAISE", evidence: undefined, reason: VOLUNTEER_CODE_UNENTITLED };
    }
    return null;
}

type SeatHolders = { orderId: string; programId: number; personIds: number[] };

/** Orders that now pay for fewer seats of a program than the people holding them. An order with no mirrored variant ids carries no seat evidence and is left out. */
export function underSeatedOrders(
    enrolls: readonly { programId: number; personId: number; shopifyOrderId: string | null }[],
    orders: ReadonlyMap<string, MirrorOrder>,
    lines: readonly { orderGid: string; variantId: string | null; currentQuantity: number }[],
    variantsByProgram: ReadonlyMap<number, ReadonlySet<string>>,
): (SeatHolders & { seats: number })[] {
    const linesByGid = new Map<string, { variantId: string; currentQuantity: number }[]>();
    for (const l of lines) {
        if (!l.variantId) continue;
        linesByGid.set(l.orderGid, [...(linesByGid.get(l.orderGid) ?? []), { variantId: l.variantId, currentQuantity: l.currentQuantity }]);
    }
    const holders = new Map<string, SeatHolders>();
    for (const e of enrolls) {
        const key = `${e.shopifyOrderId}:${e.programId}`;
        const group = holders.get(key) ?? { orderId: e.shopifyOrderId!, programId: e.programId, personIds: [] };
        group.personIds.push(e.personId);
        holders.set(key, group);
    }
    return [...holders.values()].flatMap((group) => {
        const orderLines = linesByGid.get(orders.get(group.orderId)!.orderGid);
        if (!orderLines) return [];
        const seats = orderLines.filter((l) => variantsByProgram.get(group.programId)?.has(l.variantId)).reduce((n, l) => n + l.currentQuantity, 0);
        return seats < group.personIds.length ? [{ ...group, seats }] : [];
    });
}

/**
 * Which people a restock names. All of the order's people when every seat it bought
 * for the program came back; else the people named by each fully restocked line.
 * `returned` counts the seats those lines cover; the rest name nobody.
 */
export function restockedSeats(
    lines: readonly { quantity: number; lineQuantity: number; personIds?: number[] }[], k: number, bought: number, personIds: readonly number[],
): { returned: number; named: number[] } {
    if (bought > 0 && k >= bought && personIds.length <= k) return { returned: k, named: [...personIds] };
    const named: number[] = [];
    let returned = 0;
    for (const l of lines) {
        const onLine = [...new Set(l.personIds ?? [])].filter((id) => personIds.includes(id));
        if (l.quantity !== l.lineQuantity || onLine.length !== l.quantity) continue;
        named.push(...onLine);
        returned += l.quantity;
    }
    return { returned, named };
}
