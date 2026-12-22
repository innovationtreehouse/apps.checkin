import prisma from "@/lib/prisma";
import type { DbClient } from "@/lib/db-client";
import { logger } from "@/lib/logger";
import { changeProgramStockWith } from "@/lib/shopify/stock";
import { fromWhere } from "@/lib/programs/enrollmentState";
import { activateOnPayment } from "@/lib/programs/enrollmentCommands";
import { saleStockDelta } from "@/lib/programs/saleState";
import { isOrderReversed, raisePaymentException, recordReversal } from "@/lib/finance/reconcile/exceptions";
import { takeBackRestockedSeats } from "@/lib/finance/reconcile/reversals";
import { orderEntitlesEnrollment, peopleSpentBy, surplusSeats, type EntitlementOrder, type Surplus } from "@/lib/finance/reconcile/program";
import type { Cause } from "@/lib/finance/reconcile/reasons";
import type { PaymentExceptionKind } from "@/lib/finance/reconcile/exceptions";
import { getsMemberPrice } from "@/lib/programs/memberPrice";
import { programVariantIds } from "@/lib/programs/variants";
import { explain } from "@/lib/finance/reconcile/reasons";
import { formatCents } from "@checkin/money";
import { orgToday } from "@/lib/appSettings";

/**
 * Activate paid program enrollments — the single choke point the Shopify
 * orders/paid webhook AND the reconciler both call (mirrors membership's
 * activate()). Shared with the webhook route so a MISSED webhook can be
 * recovered by the reconciler through the exact same, idempotent path.
 *
 * Per participant: a transactionally-guarded PENDING → ACTIVE flip (so a webhook
 * redelivery or a reconciler re-run can't double-activate or double-count),
 * clearing the pending timer, stamping the paying order id, and squaring the
 * public variant's stock with the seats just filled (see {@link publicStockDelta}).
 *
 * Given the order, it judges it with orderEntitlesEnrollment (lib/finance/reconcile/program.ts)
 * under the program's lock, and an order not entitled there activates nobody and is raised.
 * Without it, callers must first establish the order pays for these people.
 * A reversed order activates nobody (see {@link refuseReversedActivation}).
 * Under the order's lock it activates no more people than the order has unspent seats,
 * and raises the rest for the Board (see {@link unspentSeats}). Seats it leaves unspent
 * are raised as a surplus, so a person activated another way since the order was judged
 * is still raised as a duplicate payment. A seat paid at a price other than the
 * program's still seats its person and is raised (see {@link priceMismatch}), as is one
 * claimed before the program opened to everyone that paid more or less than it owed
 * (see {@link claimedPriceMismatch}).
 */
export interface ActivateEnrollmentInput {
    programId: number;
    /** Person ids to activate (all must belong to this program's pending set). */
    personIds: number[];
    /** Numeric Shopify order id, stored on each activated participant for reversal joins. */
    shopifyOrderId: string;
    /** The paying order's lines; seats on the claimant variant never touched public stock. Omitted = all public, uncounted. */
    lines?: { variantId: string; quantity: number; currentQuantity?: number; unitPriceCents?: number | null }[];
    /** The paying order, judged under the lock so a re-claim since the caller judged it cannot slip a short order through. */
    order?: EntitlementOrder;
}

export interface ActivateEnrollmentResult {
    activatedCount: number;
    releasedHoldCount: number;
    claimantSeatCount: number;
    /** True when the order was reversed, so nobody was activated. */
    reversed?: boolean;
    /** People left pending because the order's seats were already spent. */
    refusedPersonIds?: number[];
}

/**
 * Seats on this program's variants the order still has to give, and the people it
 * already seated, counted under the order's lock, so two activations of one order
 * cannot both spend its last seat and nobody is seated twice by it.
 * Null when the caller gave no lines: there is nothing to count against.
 */
export async function unspentSeats(
    db: DbClient,
    program: { shopifyVariantId: string | null; claimantShopifyVariantId: string | null },
    programId: number,
    shopifyOrderId: string,
    lines: ActivateEnrollmentInput["lines"],
): Promise<{ unspent: number; spentOn: Set<number> } | null> {
    if (!lines?.length || !shopifyOrderId) return null;
    const variantIds = new Set(programVariantIds(program));
    const seats = lines.filter((l) => variantIds.has(l.variantId)).reduce((n, l) => n + (l.currentQuantity ?? l.quantity), 0);
    const spentOn = await peopleSpentBy(db, shopifyOrderId, programId);
    return { unspent: Math.max(0, seats - spentOn.size), spentOn };
}

/**
 * Each filled seat must end up exactly one unit out of the public variant's stock.
 * A sale on the public variant takes its unit itself; one on the untracked claimant
 * variant takes none. A scholarship hold already took one at request time. So:
 *   held + public   → +1 (the sale took a second unit)
 *   held + claimant →  0
 *   unheld + public →  0
 *   unheld + claimant → -1
 * which sums to released holds minus claimant-paid seats.
 */
export function publicStockDelta(releasedHoldCount: number, claimantSeatCount: number): number {
    return releasedHoldCount - claimantSeatCount;
}

export const REVERSED_BEFORE_ENROLLMENT = "The order was refunded, cancelled or disputed before the enrollment activated.";

/**
 * A refunded, cancelled or disputed order activates nobody. The reversal goes in
 * the ledger (so a resolved flag still blocks), each child still awaiting payment
 * is raised to the Board (CRITICAL, emailed), and any seat a refund restocked is
 * taken back off sale. Shared by the webhook, the reconciler and the gate below.
 */
export async function refuseReversedActivation(programId: number, personIds: number[], shopifyOrderId: string): Promise<void> {
    logger.warn(`[enroll] order ${shopifyOrderId} was reversed before program ${programId} activated — NOT activated, raised to the board`);
    await recordReversal(shopifyOrderId, "REVERSED_BEFORE_ACTIVATION");
    for (const personId of personIds) {
        const pending = await prisma.programParticipant.findUnique({
            where: { programId_personId: { programId, personId }, ...fromWhere("PENDING_UNPAID") },
            select: { personId: true },
        });
        if (pending) await raisePaymentException("REVERSED_BEFORE_ACTIVATION", { shopifyOrderId, programId, personId, severity: "CRITICAL", reason: REVERSED_BEFORE_ENROLLMENT });
    }
    const program = await prisma.program.findUnique({ where: { id: programId }, select: { shopifyVariantId: true } });
    await takeBackRestockedSeats(shopifyOrderId, { id: programId, shopifyVariantId: program?.shopifyVariantId ?? null });
}

/**
 * The order's seat price set against the program's price, when a seat line differs
 * from it: the Board may have changed the price while the family's checkout was
 * open. Both variants sell at the full price (members pay through a code), so the
 * line's unit price before discounts is compared with the full price. Null when
 * they agree or either price is unknown.
 */
export function priceMismatch(
    program: { shopifyVariantId: string | null; claimantShopifyVariantId: string | null; nonOrgMemberPriceCents: number | null },
    lines: ActivateEnrollmentInput["lines"] = [],
): string | null {
    const price = program.nonOrgMemberPriceCents;
    if (price == null) return null;
    const variantIds = new Set(programVariantIds(program));
    const paid = lines.find((l) => variantIds.has(l.variantId) && l.unitPriceCents != null && l.unitPriceCents !== price)?.unitPriceCents;
    return paid == null ? null : `Paid ${formatCents(paid)} per seat; the program's price is ${formatCents(price)}. The family is seated; settle the difference by hand.`;
}

/**
 * An order that paid more or less than its places owe. A place that keeps the price it
 * was claimed at pays through a code worth a fixed amount off, so a code minted at one
 * full price and used on a checkout opened at another pays the wrong amount. What the
 * seats cost after the order's discounts is compared with `owedCents`, one entry per
 * place. Null when they agree or a seat's price is unknown.
 */
export function claimedPriceMismatch(
    program: { shopifyVariantId: string | null; claimantShopifyVariantId: string | null },
    lines: NonNullable<ActivateEnrollmentInput["lines"]>,
    discountCents: number,
    owedCents: number[],
): string | null {
    const variantIds = new Set(programVariantIds(program));
    const seatLines = lines.filter((l) => variantIds.has(l.variantId));
    const seats = seatLines.reduce((n, l) => n + l.quantity, 0);
    if (seats === 0 || seatLines.some((l) => l.unitPriceCents == null)) return null;
    // ponytail: the order's whole discount is taken as the seats'; read each line's own if carts ever mix coupons.
    const total = seatLines.reduce((n, l) => n + (l.unitPriceCents ?? 0) * l.quantity, 0) - discountCents;
    const paid = Math.round((Math.max(total, 0) * owedCents.length) / seats);
    const owed = owedCents.reduce((n, c) => n + c, 0);
    return paid === owed ? null : `Paid ${formatCents(paid)} for ${owedCents.length === 1 ? "a place that owes" : `${owedCents.length} places that owe`} ${formatCents(owed)}, claimed before the program opened to everyone. The family is seated; settle the difference by hand.`;
}

/** What to tell the Board when the order paid the wrong price for the people it seated, or null. */
async function wrongPrice(
    program: Parameters<typeof priceMismatch>[0] & Parameters<typeof getsMemberPrice>[0] & { orgMemberPriceCents: number | null },
    programId: number,
    personIds: number[],
    lines: NonNullable<ActivateEnrollmentInput["lines"]>,
    discountCents: number,
): Promise<string | null> {
    const fullPrice = program.nonOrgMemberPriceCents;
    if (fullPrice == null) return null;
    const places = await prisma.programParticipant.findMany({ where: { programId, personId: { in: personIds }, status: "ACTIVE" }, select: { claimedFullPriceCents: true } });
    if (places.every((p) => p.claimedFullPriceCents == null)) return priceMismatch(program, lines);
    // One order pays for one household, so its first person answers for all.
    const memberPrice = program.orgMemberPriceCents != null && await getsMemberPrice(program, personIds[0]) ? program.orgMemberPriceCents : Infinity;
    return claimedPriceMismatch(program, lines, discountCents, places.map((p) => Math.min(memberPrice, fullPrice, p.claimedFullPriceCents ?? fullPrice)));
}

const NOBODY = {
    activatedCount: 0,
    activatedPersonIds: [] as number[],
    releasedHoldCount: 0,
    claimantSeatCount: 0,
    delta: 0,
    reversed: false,
    refusedPersonIds: [] as number[],
    surplus: undefined as Surplus | undefined,
    seats: null as { seats: number; used: number } | null,
    refusal: null as { kind: PaymentExceptionKind | null; why?: Cause } | null,
};

/** What to raise for the people an activation refused: the judgement's own kind, else a seat shortfall. Null raises nothing. */
async function refusalRaise(
    refusal: { kind: PaymentExceptionKind | null; why?: Cause } | null,
    seats: { seats: number; used: number } | null,
    waiting: number,
): Promise<{ kind: PaymentExceptionKind; reason?: string } | null> {
    if (refusal) return refusal.kind ? { kind: refusal.kind, reason: refusal.why ? await explain(refusal.why) : undefined } : null;
    return { kind: "AMOUNT_MISMATCH", reason: seats ? await explain({ cause: "seat_shortfall", facts: { ...seats, waiting } }) : undefined };
}

export async function activateProgramEnrollment(input: ActivateEnrollmentInput): Promise<ActivateEnrollmentResult> {
    const { programId, personIds, shopifyOrderId, lines = [], order } = input;
    const program = await prisma.program.findUnique({
        where: { id: programId },
        select: { shopifyVariantId: true, claimantShopifyVariantId: true, maxParticipants: true, startAt: true, offSaleAt: true, saleEndedAt: true, endAt: true, appliesToYear: true, orgMemberPriceCents: true, nonOrgMemberPriceCents: true },
    });
    const today = await orgToday();

    const claimantVariantId = program?.claimantShopifyVariantId;
    const claimantPaid = claimantVariantId
        ? lines.filter((l) => l.variantId === claimantVariantId).reduce((n, l) => n + (l.currentQuantity ?? l.quantity), 0)
        : 0;

    // The flips and the stock delta they cause commit together under the program's
    // stock lock, so no hold stamp lands between a flip and its count.
    const { result, landed } = await changeProgramStockWith({ id: programId, shopifyVariantId: program?.shopifyVariantId ?? null }, "activation", async (tx) => {
        // Holds the order's reversal lock to commit: a refund is either seen here, or waits and then finds the flipped rows.
        if (shopifyOrderId && (await isOrderReversed(tx, shopifyOrderId))) {
            return { result: { ...NOBODY, reversed: true }, delta: 0 };
        }
        const entitlement = order ? await orderEntitlesEnrollment(order, programId, personIds, tx) : null;
        // With nobody awaiting payment nobody is seated anyway; the surplus count below raises any unused seats.
        if (entitlement && !entitlement.ok && !entitlement.nothingAwaiting) {
            return { result: { ...NOBODY, reversed: entitlement.kind === "REVERSED_BEFORE_ACTIVATION", refusedPersonIds: personIds, refusal: entitlement }, delta: 0 };
        }
        const cap = program ? await unspentSeats(tx, program, programId, shopifyOrderId, lines) : null;
        let activatedCount = 0;
        const activatedPersonIds: number[] = [];
        let releasedHoldCount = 0;
        const refusedPersonIds: number[] = [];
        for (const personId of personIds) {
            // A person the order already seated, who left and came back, is not seated by it again.
            if (cap !== null && (activatedCount >= cap.unspent || cap.spentOn.has(personId))) {
                refusedPersonIds.push(personId);
                continue;
            }
            // Guarded PENDING → ACTIVE: status flip and hold release in one write (invariant I1),
            // idempotent for a redelivery (the row is already ACTIVE → 0 rows). Whether a hold
            // was released is read off which guarded write matched, never off a pre-read.
            const { activated, released } = await activateOnPayment(tx, { programId, personId }, shopifyOrderId);
            if (!activated) {
                logger.warn(`[enroll] Participant ${personId} not pending in program ${programId} — ignoring payment.`);
                continue;
            }
            activatedCount += 1;
            activatedPersonIds.push(personId);
            releasedHoldCount += released;
            logger.info(`[enroll] Marked participant ${personId} ACTIVE for program ${programId}`);
        }
        const seats = cap !== null ? { seats: cap.unspent + cap.spentOn.size, used: cap.spentOn.size + activatedCount } : null;
        const surplus = seats !== null ? await surplusSeats(tx, shopifyOrderId, programId, personIds, { ...seats, waiting: 0 }) : undefined;
        // Uncapped programs don't track public stock, so there is nothing to take a claimant seat from.
        const claimantSeatCount = program?.maxParticipants != null ? Math.min(claimantPaid, activatedCount) : 0;
        // Once the sale has ended only a reduction goes through, so no seat goes back on sale.
        const delta = program ? saleStockDelta(program, publicStockDelta(releasedHoldCount, claimantSeatCount), today) : 0;
        return { result: { activatedCount, activatedPersonIds, releasedHoldCount, claimantSeatCount, delta, reversed: false, refusedPersonIds, surplus, seats, refusal: null }, delta };
    }, { deferred: true });

    const { activatedCount, activatedPersonIds, releasedHoldCount, claimantSeatCount, delta, reversed, refusedPersonIds, surplus, seats, refusal } = result;
    // After commit: the refusal records the reversal on its own connection, which needs the order's lock released.
    if (reversed) {
        await refuseReversedActivation(programId, personIds, shopifyOrderId);
        return { activatedCount: 0, releasedHoldCount: 0, claimantSeatCount: 0, reversed: true };
    }
    // The same exception the order check raises; only a child still pending is raised.
    const raise = refusedPersonIds.length > 0 ? await refusalRaise(refusal, seats, refusedPersonIds.length) : null;
    if (raise) {
        for (const personId of refusedPersonIds) {
            const pending = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId }, ...fromWhere("PENDING_UNPAID") },
                select: { personId: true },
            });
            if (pending) await raisePaymentException(raise.kind, { shopifyOrderId, programId, personId, reason: raise.reason });
        }
    }
    // Keyed like the order check's own raise (kind, order, person), so a surplus it already raised is not raised twice.
    if (surplus) await raisePaymentException(surplus.kind, { shopifyOrderId, programId, personId: surplus.personId ?? personIds[0] ?? null, reason: await explain(surplus.why) });
    const mismatch = program && activatedPersonIds.length > 0 ? await wrongPrice(program, programId, activatedPersonIds, lines, order?.discountCents ?? 0) : null;
    if (mismatch) await raisePaymentException("AMOUNT_MISMATCH", { shopifyOrderId, programId, personId: activatedPersonIds[0], evidence: mismatch, reason: mismatch });
    if (!landed) logger.error(`[enroll] Failed to adjust public stock by ${delta} for program ${programId} (${releasedHoldCount} hold(s) released, ${claimantSeatCount} claimant seat(s)) — capacity may be out of sync.`);

    return { activatedCount, releasedHoldCount, claimantSeatCount, ...(refusedPersonIds.length > 0 && { refusedPersonIds }) };
}
