import prisma from "@/lib/prisma";
import { fromWhere } from "@/lib/programs/enrollmentState";
import { orderEntitlesEnrollment, seatsSpentBy } from "@/lib/programs/orderEntitlement";
import { programVariantIds } from "@/lib/programs/variants";
import { parseCheckinAccountIds } from "@/lib/shopify/accountIds";
import * as mirror from "@/lib/shopifyRead/client";
import type { MirrorOrder } from "@/lib/shopifyRead/client";
import type { PaymentExceptionKind } from "./exceptions";
import { NO_MEMBERSHIP_ITEM, nothingDue, resolveMembershipProcess, REVERSED_BEFORE_MEMBERSHIP } from "./membership";
import { fallbackProgramMatch } from "./program";
import { dependsOnAppState, explain, type Cause, type SeatFacts } from "./reasons";
import { reversalReason } from "./reversals";

/** A reason worked out when the page loads; `asOfNow` when it rests on the app's state now. */
export interface Diagnosis {
    reason: string;
    asOfNow: boolean;
}

/** The stored row a diagnosis is for. */
export interface DiagnosedRow {
    kind: PaymentExceptionKind;
    processId: number | null;
    programId: number | null;
    personId: number | null;
    evidence: string | null;
}

/** What each kind means, for a row whose cause cannot be worked out from the order. */
const KIND_MEANING: Record<PaymentExceptionKind, string> = {
    PAID_WHILE_BLOCKED: "The household paid while its application was blocked; a refund is likely needed.",
    NO_ITEM: "The order carries none of the products the app sells for what it was matched to.",
    UNMATCHED_ORDER: "The order matched no application or enrollment the app could act on.",
    REFUND: "Shopify shows a refund on the order after it paid for this.",
    CHARGEBACK: "The buyer disputed the payment with their bank.",
    CANCELLED: "Shopify shows the order cancelled after it paid for this.",
    REVERSED_BEFORE_ACTIVATION: "The order was refunded, cancelled or disputed before what it paid for activated.",
    AMOUNT_MISMATCH: "The order does not pay for the seats or items the app holds against it.",
    ACTIVE_WITHOUT_PAYMENT: "Active with no store order and no Board-recorded payment on record.",
    DISCOUNT_UNAUTHORIZED: "The order used a discount code the household was not entitled to.",
    PAYMENT_UNVERIFIABLE: "The app records a store order as the payment, but the Shopify copy does not hold that order.",
    DENIED_HOUSEHOLD_ACTIVITY: "Something reached a denied household after the denial.",
    DUPLICATE_PAYMENT: "The order pays for a seat someone already holds.",
    UNCLAIMED_SEATS: "The order has seats nobody waiting to pay uses.",
    MIXED_HOUSEHOLDS: "The order names children from more than one household; one order pays for one household.",
    DUPLICATE_MEMBERSHIP_PAYMENT: "The household paid again for a membership year already settled.",
    CHECK_FAILED: "The daily check could not process this order.",
    CHECK_STOPPED: "The daily check failed on too many orders and stopped at this one until it is fixed.",
};

/** Evidence written as a sentence for the Board, rather than a reopen key such as `seats=2`. */
function isWording(evidence: string | null): evidence is string {
    return !!evidence && evidence.includes(" ") && !evidence.includes("=");
}

/**
 * Why a stored problem was raised, worked out from the order and the app's state now,
 * for a row raised before reasons were stored. Causes read off the order alone come out
 * as they did when raised; the rest are true as of now.
 */
export async function diagnose(row: DiagnosedRow, order: MirrorOrder | null): Promise<Diagnosis> {
    if (isWording(row.evidence)) return { reason: row.evidence, asOfNow: false };
    const cause = await causeOf(row, order);
    if (cause) return { reason: await explain(cause), asOfNow: dependsOnAppState(cause) };
    return { reason: fixedReason(row, order), asOfNow: readsLiveRefund(row, order) };
}

/** A refund reason worded from the order's refunded amount now, which a later refund changes. */
function readsLiveRefund(row: DiagnosedRow, order: MirrorOrder | null): boolean {
    return row.kind === "REFUND" && !!order && order.totalRefundedCents > 0;
}

function fixedReason(row: DiagnosedRow, order: MirrorOrder | null): string {
    if (row.kind === "REFUND" || row.kind === "CANCELLED" || row.kind === "CHARGEBACK") return reversalReason(row.kind, order ?? undefined);
    if (row.kind === "NO_ITEM" && row.processId !== null) return NO_MEMBERSHIP_ITEM;
    if (row.kind === "REVERSED_BEFORE_ACTIVATION" && row.processId !== null) return REVERSED_BEFORE_MEMBERSHIP;
    return KIND_MEANING[row.kind];
}

async function causeOf(row: DiagnosedRow, order: MirrorOrder | null): Promise<Cause | null> {
    if (row.kind === "UNMATCHED_ORDER") {
        if (row.processId !== null) return nothingDue(row.processId);
        return order ? unmatchedCause(order) : null;
    }
    if (!order || row.programId === null) return null;
    if (row.kind === "DUPLICATE_PAYMENT" || row.kind === "UNCLAIMED_SEATS") return seatCause(row.kind, order, row.programId, row.personId);
    if (row.kind === "AMOUNT_MISMATCH" && row.evidence === null) {
        return { cause: "seat_shortfall", facts: await seatFacts(order, row.programId) };
    }
    return null;
}

/** Walks the reconciler's own matching, membership first, to the first reason the order cannot be acted on. */
export async function unmatchedCause(order: MirrorOrder): Promise<Cause> {
    const proc = await resolveMembershipProcess(order);
    if (proc !== "none") {
        if ("unmatched" in proc) return proc.unmatched;
        return proc.awaiting ? { cause: "no_cause_found" } : nothingDue(proc.id);
    }

    const programRaw = mirror.orderAttr(order, "Program_ID");
    const accountRaw = mirror.orderAttr(order, "CheckMeIn_Account_ID");
    let programId: number;
    let personIds: number[];
    if (programRaw && accountRaw) {
        programId = parseInt(programRaw, 10);
        personIds = parseCheckinAccountIds(accountRaw);
        if (isNaN(programId) || personIds.length === 0) return { cause: "program_attrs_unreadable" };
    } else {
        const fallback = await fallbackProgramMatch(order);
        if (!fallback) return { cause: "no_cause_found" };
        if ("unmatched" in fallback) return fallback.unmatched;
        ({ programId, personIds } = fallback);
    }
    const lines = await mirror.orderLines(order.orderGid);
    const entitlement = await orderEntitlesEnrollment({ ...order, lines, checkoutSig: mirror.orderAttr(order, "CheckMeIn_Checkout_Sig") }, programId, personIds);
    return entitlement.ok ? { cause: "no_cause_found" } : entitlement.why ?? { cause: "no_cause_found" };
}

/** The order's seats on the program now: on its lines, spent by people it seated, and wanted by people it names who still wait to pay. */
async function seatFacts(order: MirrorOrder, programId: number): Promise<SeatFacts> {
    const program = await prisma.program.findUnique({ where: { id: programId }, select: { shopifyVariantId: true, claimantShopifyVariantId: true } });
    const variantIds = new Set(program ? programVariantIds(program) : []);
    const seats = (await mirror.orderLines(order.orderGid)).filter((l) => variantIds.has(l.variantId)).reduce((n, l) => n + l.currentQuantity, 0);
    const used = Math.min(seats, order.legacyId ? await seatsSpentBy(prisma, order.legacyId, programId) : 0);
    const named = parseCheckinAccountIds(mirror.orderAttr(order, "CheckMeIn_Account_ID") ?? "");
    const waiting = named.length
        ? await prisma.programParticipant.count({ where: { programId, personId: { in: named }, ...fromWhere("PENDING_UNPAID") } })
        : 0;
    return { seats, used, waiting };
}

async function seatCause(kind: "DUPLICATE_PAYMENT" | "UNCLAIMED_SEATS", order: MirrorOrder, programId: number, personId: number | null): Promise<Cause> {
    const facts = await seatFacts(order, programId);
    if (kind === "DUPLICATE_PAYMENT" && personId !== null) {
        const held = await prisma.programParticipant.findUnique({
            where: { programId_personId: { programId, personId } },
            select: { status: true, shopifyOrderId: true },
        });
        if (held?.status === "ACTIVE" && held.shopifyOrderId !== order.legacyId) {
            return { cause: "seat_already_paid", facts, personId, otherOrderId: held.shopifyOrderId };
        }
    }
    return { cause: "seats_unclaimed", facts };
}
