import prisma from "@/lib/prisma";
import type { DbClient } from "@/lib/db-client";
import type { PaymentExceptionKind } from "@/lib/finance/reconcile/exceptions";
import { isPaid, isReversed } from "@/lib/finance/reconcile/orderStatus";
import type { Cause, SeatFacts } from "@/lib/finance/reconcile/reasons";
import { verifyCheckout } from "@/lib/programs/checkoutSignature";
import { fromWhere } from "@/lib/programs/enrollmentState";
import { programVariantIds } from "@/lib/programs/variants";
import type { MirrorOrder } from "@/lib/shopifyRead/client";

/** The order facts a program entitlement is judged on — built from the webhook
 *  payload or the mirror, so both paths judge the same thing. */
export interface EntitlementOrder extends Pick<MirrorOrder, "financialStatus" | "cancelledAt" | "totalRefundedCents" | "discountCents" | "legacyId"> {
    /** `quantity` is the original count; `currentQuantity` excludes units an edit or refund took off. */
    lines: { variantId: string; quantity: number; currentQuantity: number; unitPriceCents?: number | null }[];
    /** The order's CheckMeIn_Checkout_Sig cart attribute (lib/programs/checkoutSignature). */
    checkoutSig: string | null;
}

/** A paid seat no pending enrollment consumes, raised for the board alongside (or instead of) activation. */
export interface Surplus {
    kind: "DUPLICATE_PAYMENT" | "UNCLAIMED_SEATS";
    personId?: number;
    why: Cause;
}

/**
 * ok, or the exception to raise; `kind: null` = nothing to do yet, raise nothing.
 * `spent`: every seat the order carries already paid for an earlier enrollment, so it is a replay.
 */
export type Entitlement =
    | { ok: true; surplus?: Surplus }
    | { ok: false; kind: PaymentExceptionKind | null; personId?: number; nothingAwaiting?: true; spent?: true; why?: Cause };

/**
 * Does this order pay for activating these people in this program? Paid and not
 * reversed, names people from one household only (else MIXED_HOUSEHOLDS), carries
 * one of the program's variants (public or claimant), has a checkout signature that
 * household's own checkout made for exactly these people (else UNMATCHED_ORDER),
 * and has at least one unspent seat per person still awaiting payment. A seat the order already activated
 * someone with is spent, whether that person is still enrolled or has since left.
 * An order with every seat spent is a replay: it activates nobody and raises
 * nothing. A shortfall of unspent seats activates nobody: the order cannot say
 * which of the household it was meant for, so the board decides.
 *
 * Unspent seats beyond those awaiting payment are a surplus for the board:
 * DUPLICATE_PAYMENT when a person named is already enrolled (paid, comped or
 * approved), else UNCLAIMED_SEATS (withdrawn, expired, or extra quantity).
 * Matched per person, so siblings paying on separate orders never trip it.
 * Inventory is never adjusted.
 */
export async function orderEntitlesEnrollment(order: EntitlementOrder, programId: number, personIds: number[], db: DbClient = prisma): Promise<Entitlement> {
    const awaiting = await db.programParticipant.count({ where: { programId, personId: { in: personIds }, ...fromWhere("PENDING_UNPAID") } });
    if (awaiting === 0 && !isPaid(order)) return { ok: false, kind: null, nothingAwaiting: true };
    if (isReversed(order)) return { ok: false, kind: "REVERSED_BEFORE_ACTIVATION" };
    if (!isPaid(order)) return { ok: false, kind: null };
    const households = await householdsOf(db, personIds);
    if (households.length > 1) return { ok: false, kind: "MIXED_HOUSEHOLDS", why: { cause: "mixed_households", households: households.length } };

    const program = await db.program.findUnique({ where: { id: programId }, select: { shopifyVariantId: true, claimantShopifyVariantId: true } });
    const variantIds = new Set(program ? programVariantIds(program) : []);
    const seats = order.lines.filter((l) => variantIds.has(l.variantId)).reduce((n, l) => n + l.currentQuantity, 0);
    const used = Math.min(seats, order.legacyId ? await seatsSpentBy(db, order.legacyId, programId) : 0);
    const unspent = seats - used;
    if (awaiting === 0) {
        const surplus = await surplusSeats(db, order.legacyId, programId, personIds, { seats, used, waiting: 0 });
        return { ok: false, kind: surplus?.kind ?? null, personId: surplus?.personId, nothingAwaiting: true, why: surplus?.why ?? { cause: "nothing_awaiting" } };
    }
    if (seats === 0) return { ok: false, kind: "NO_ITEM", why: { cause: "no_program_item" } };
    if (unspent === 0) return { ok: false, kind: null, spent: true };
    const unmatched = checkoutMismatch(programId, personIds, households, order.checkoutSig);
    if (unmatched) return { ok: false, kind: "UNMATCHED_ORDER", why: unmatched };
    if (unspent < awaiting) return { ok: false, kind: "AMOUNT_MISMATCH", why: { cause: "seat_shortfall", facts: { seats, used, waiting: awaiting } } };
    return { ok: true, surplus: await surplusSeats(db, order.legacyId, programId, personIds, { seats, used, waiting: awaiting }) };
}

/** Why the order's checkout signature does not tie it to these people, or null when it does. */
function checkoutMismatch(programId: number, personIds: number[], households: number[], sig: string | null): Cause | null {
    if (households.length === 0) return { cause: "no_household", personIds };
    if (!sig) return { cause: "no_signature" };
    return verifyCheckout(programId, personIds, households[0], sig) ? null : { cause: "signature_mismatch" };
}

/** The households the people an order names live in; one order pays for one household. */
async function householdsOf(db: DbClient, personIds: number[]): Promise<number[]> {
    const rows = await db.person.findMany({
        where: { id: { in: personIds } },
        select: { householdId: true },
        distinct: ["householdId"],
    });
    return rows.map((r) => r.householdId);
}

/** The seats left once those used and those waiting are counted are surplus. */
export async function surplusSeats(db: DbClient, shopifyOrderId: string | null, programId: number, personIds: number[], facts: SeatFacts): Promise<Surplus | undefined> {
    if (facts.seats - facts.used - facts.waiting <= 0) return undefined;
    // Ordered, so the order check and activation name the same person and their raises coincide.
    const active = await db.programParticipant.findMany({
        where: { programId, personId: { in: personIds }, status: "ACTIVE" },
        select: { personId: true, shopifyOrderId: true },
        orderBy: { personId: "asc" },
    });
    const otherwisePaid = active.filter((r) => !shopifyOrderId || r.shopifyOrderId !== shopifyOrderId);
    if (otherwisePaid.length === 0) return { kind: "UNCLAIMED_SEATS", why: { cause: "seats_unclaimed", facts } };
    const { personId, shopifyOrderId: otherOrderId } = otherwisePaid[0];
    return { kind: "DUPLICATE_PAYMENT", personId, why: { cause: "seat_already_paid", facts, personId, otherOrderId } };
}

/**
 * Distinct people this order activated in this program: those still active on it
 * and those who have since left (removed or withdrawn). Each spent one of its seats.
 * Scoped by order, not by the people a caller names, because the seats belong to the order.
 */
export async function seatsSpentBy(db: DbClient, shopifyOrderId: string, programId: number): Promise<number> {
    return (await peopleSpentBy(db, shopifyOrderId, programId)).size;
}

/** The people behind {@link seatsSpentBy}: each already took one of the order's seats. */
export async function peopleSpentBy(db: DbClient, shopifyOrderId: string, programId: number): Promise<Set<number>> {
    const seats = await db.programOrderSeat.findMany({ where: { shopifyOrderId, programId }, select: { personId: true } });
    return new Set(seats.map((s) => s.personId));
}
