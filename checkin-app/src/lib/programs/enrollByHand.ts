import { ServiceError } from "@checkin/component-kit";
import type { EnrollmentBasis, ProgramParticipant } from "@/generated/prisma/client";
import type { TxClient } from "@/lib/db-client";
import { activateByHand, type ByHandColumns } from "@/lib/programs/enrollmentCommands";
import { publicStockDelta, unspentSeats } from "@/lib/programs/activateEnrollment";
import { saleStockDelta } from "@/lib/programs/saleState";
import { isOrderReversed } from "@/lib/finance/reconcile/exceptions";
import { isPaid, isReversed } from "@/lib/finance/reconcile/orderStatus";
import * as mirror from "@/lib/shopifyRead/client";

export const ENROLLMENT_BASES = ["OUTSIDE_PAYMENT", "MATCHED_ORDER", "COMP"] as const satisfies readonly EnrollmentBasis[];

export function isEnrollmentBasis(v: unknown): v is EnrollmentBasis {
    return (ENROLLMENT_BASES as readonly unknown[]).includes(v);
}

export type HandProgram = {
    id: number;
    maxParticipants: number | null;
    shopifyVariantId: string | null;
    claimantShopifyVariantId: string | null;
    startAt: Date;
    offSaleAt: Date | null;
    saleEndedAt: Date | null;
};

/** A matched store order, read from the mirror before the transaction. */
export type MatchedOrder = {
    shopifyOrderId: string;
    lines: { variantId: string; quantity: number; currentQuantity: number }[];
    /** The program and people the app's checkout signed onto the order, when it went through that checkout. */
    cartProgramId: number | null;
    cartPersonIds: number[] | null;
};

/**
 * Look up the order a Board or Finance member matched by hand. Refused unless the
 * mirror holds it as a real, paid, unreversed order; the seat count is judged later,
 * under the order's lock.
 */
export async function readMatchedOrder(shopifyOrderId: string): Promise<MatchedOrder> {
    if (!mirror.isConfigured()) throw new ServiceError(503, "The store's order records are not connected, so an order cannot be matched.");
    const [order] = await mirror.ordersByLegacyIds([shopifyOrderId]);
    if (!order) throw new ServiceError(409, "No store order with that id.");
    if (isReversed(order) || !isPaid(order)) throw new ServiceError(409, "That order is not paid, or was refunded or cancelled.");
    const program = mirror.orderAttr(order, "Program_ID");
    const people = mirror.orderAttr(order, "CheckMeIn_Account_ID");
    return {
        shopifyOrderId,
        lines: await mirror.orderLines(order.orderGid),
        cartProgramId: program ? parseInt(program, 10) : null,
        cartPersonIds: people ? people.split(",").map((s) => parseInt(s.trim(), 10)) : null,
    };
}

/**
 * Refuse a matched order that cannot pay for this person's place: made for another
 * program or person, reversed, or with no seat left. Takes the order's lock.
 */
export async function refuseUnusableOrder(tx: TxClient, program: HandProgram, personId: number, order: MatchedOrder): Promise<void> {
    // An order the app's checkout made pays only for the program and people it names, so a
    // hand match places each of them in turn, never anyone else.
    if ((order.cartProgramId !== null && order.cartProgramId !== program.id)
        || (order.cartPersonIds !== null && !order.cartPersonIds.includes(personId))) {
        throw new ServiceError(409, "That order's checkout was for another program, or did not name this person.");
    }
    if (await isOrderReversed(tx, order.shopifyOrderId)) throw new ServiceError(409, "That order was refunded or cancelled.");
    const cap = await unspentSeats(tx, program, program.id, order.shopifyOrderId, order.lines);
    if (cap?.spentOn.has(personId)) throw new ServiceError(409, "That order already paid for this person's earlier place.");
    if (!cap?.unspent) throw new ServiceError(409, "That order has no seat in this program left to give.");
}

/**
 * Activate an unpaid place in place, recording what it stands for. Runs inside the
 * caller's changeProgramStockWith transaction and returns the stock delta it causes.
 *
 * Paid outside the store or comped: a held seat stays off sale as a seat taken
 * without a sale; an unheld one on a capped program comes off sale now.
 * A matched order counts as that order's own activation would, and its seat is
 * spent under the order's lock, so the webhook and reconciler cannot spend it again.
 */
export async function enrollByHandIn(
    tx: TxClient,
    program: HandProgram,
    personId: number,
    basis: EnrollmentBasis,
    order: MatchedOrder | null,
    actorId: number,
    note: string,
    today: Date,
): Promise<{ row: ProgramParticipant; delta: number }> {
    const matched = basis === "MATCHED_ORDER";
    if (matched !== !!order) throw new ServiceError(400, "A store order is matched only with its id.");
    if (order) await refuseUnusableOrder(tx, program, personId, order);

    const now = new Date();
    const capped = program.maxParticipants !== null;
    const byHand = (held: boolean): ByHandColumns => ({
        pendingSince: null,
        enrollmentBasis: basis,
        shopifyOrderId: order?.shopifyOrderId ?? null,
        ...(!matched && (held || capped) && { seatTakenWithoutSaleAt: now }),
    });
    const activated = await activateByHand(tx, { programId: program.id, personId }, byHand, actorId, note);
    if (!activated) throw new ServiceError(409, "This place is no longer unpaid. Reload and try again.");
    const { row, held } = activated;

    const claimantSeat = order && capped && order.lines.some((l) => l.variantId === program.claimantShopifyVariantId && l.currentQuantity > 0) ? 1 : 0;
    const raw = matched ? publicStockDelta(held, claimantSeat) : held || !capped ? 0 : -1;

    return { row, delta: saleStockDelta(program, raw, today) };
}
