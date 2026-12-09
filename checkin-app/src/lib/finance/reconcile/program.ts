import prisma from "@/lib/prisma";
import type { DbClient } from "@/lib/db-client";
import { logger } from "@/lib/logger";
import { leadMembersWhere } from "@/lib/household/leads";
import { unentitledMemberCodeUse } from "@/lib/programs/memberDiscountCode";
import { fromWhere } from "@/lib/programs/enrollmentState";
import { programVariantIds } from "@/lib/programs/variants";
import { verifyCheckout } from "@/lib/programs/checkoutSignature";
import * as mirror from "@/lib/shopifyRead/client";
import type { MirrorOrder } from "@/lib/shopifyRead/client";
import { parseCheckinAccountIds } from "@/lib/shopify/accountIds";
import { raisePaymentException, type PaymentExceptionKind } from "./exceptions";
import { isPaid, isReversed } from "./orderStatus";
import { explain, type Cause, type SeatFacts } from "./reasons";

/** The order facts a program entitlement is judged on — built from the webhook
 *  payload or the mirror, so both paths judge the same thing. */
export interface EntitlementOrder extends Pick<MirrorOrder, "financialStatus" | "cancelledAt" | "totalRefundedCents" | "legacyId"> {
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
    // A withdrawn row still carries the order until a re-enrolment clears it; the audit keeps it after.
    const holders = await db.programParticipant.findMany({
        where: { programId, shopifyOrderId, OR: [fromWhere("ACTIVE"), fromWhere("WITHDRAWN")] },
        select: { personId: true },
    });
    const left = await db.auditLog.findMany({
        where: {
            tableName: "ProgramParticipant",
            secondaryAffectedEntity: programId,
            OR: [
                { action: "DELETE", oldData: { path: ["shopifyOrderId"], equals: shopifyOrderId } },
                {
                    action: "EDIT",
                    AND: [
                        { newData: { path: ["status"], equals: "WITHDRAWN" } },
                        { newData: { path: ["shopifyOrderId"], equals: shopifyOrderId } },
                    ],
                },
            ],
        },
        select: { affectedEntityId: true },
    });
    return new Set([...holders.map((h) => h.personId), ...left.map((d) => d.affectedEntityId)]);
}

/**
 * Program forward recovery: a paid order whose enrollments are still PENDING is a
 * missed webhook. Judged by orderEntitlesEnrollment, the same check the webhook
 * makes. Returns true if claimed.
 */
export async function reconcileForwardProgram(order: MirrorOrder): Promise<boolean> {
    if (order.legacyId) {
        const known = await prisma.programParticipant.findFirst({ where: { shopifyOrderId: order.legacyId }, select: { programId: true } });
        if (known) {
            if ((await unspentOn(order, known.programId)) <= 0) return true;
            // A hand match spent part of an order no checkout tied to anyone: nobody the app can
            // name holds the rest, so the Board places its seats.
            if (!mirror.orderAttr(order, "Program_ID")) {
                await raisePaymentException("UNCLAIMED_SEATS", { shopifyOrderId: order.legacyId, programId: known.programId, reason: HAND_MATCHED_SEATS_LEFT });
                return true;
            }
            // A checkout order with seats left is judged like any other.
        }
    }

    // Preferred: the cart attributes the enroll flow's checkout link set — the same
    // keys the orders/paid webhook credits.
    const programRaw = mirror.orderAttr(order, "Program_ID");
    const accountRaw = mirror.orderAttr(order, "CheckMeIn_Account_ID");
    if (programRaw && accountRaw) {
        const programId = parseInt(programRaw, 10);
        const ids = parseCheckinAccountIds(accountRaw);
        if (isNaN(programId) || ids.length === 0) {
            if (isPaid(order)) await raisePaymentException("UNMATCHED_ORDER", { shopifyOrderId: order.legacyId, reason: await explain({ cause: "program_attrs_unreadable" }) });
            return true;
        }
        return activateProgramFromOrder(order, programId, ids);
    }

    // Fallback for orders without attributes: the purchaser (household lead) and
    // everyone in their household. Claims the order only when it carries a pending
    // program's variant (public or claimant) — anything else (merch, a donation)
    // passes untouched. Such an order carries no checkout signature, so the shared
    // check raises it for the board instead of activating.
    if (!isPaid(order)) return false;
    const fallback = await fallbackProgramMatch(order);
    if (!fallback) return false;
    if ("unmatched" in fallback) {
        await raisePaymentException("UNMATCHED_ORDER", { shopifyOrderId: order.legacyId, reason: await explain(fallback.unmatched) });
        return true;
    }
    return activateProgramFromOrder(order, fallback.programId, fallback.personIds);
}

/** Why a hand-matched order's left-over seats are the Board's to place. */
export const HAND_MATCHED_SEATS_LEFT = "The order was matched by hand and has seats left, but no checkout ties them to anyone.";

/**
 * The program and people an order without checkout attributes pays for: the buyer's
 * household's pending enrollments in a program whose variant the order carries. Null
 * when the order is no program order of theirs.
 */
export async function fallbackProgramMatch(order: Pick<MirrorOrder, "customerEmail" | "orderGid">): Promise<{ programId: number; personIds: number[] } | { unmatched: Cause } | null> {
    const email = order.customerEmail?.toLowerCase().trim();
    if (!email) return null;
    const leads = await prisma.person.findMany({ where: { email, ...leadMembersWhere() }, select: { householdId: true } });
    const householdIds = [...new Set(leads.map((l) => l.householdId))];
    if (householdIds.length === 0) return null;

    const pending = await prisma.programParticipant.findMany({
        where: { person: { householdId: { in: householdIds } }, status: "PENDING" },
        select: { programId: true, personId: true, program: { select: { shopifyVariantId: true, claimantShopifyVariantId: true } } },
    });
    if (pending.length === 0) return null;

    const orderVariants = new Set((await mirror.orderLines(order.orderGid)).map((l) => l.variantId));
    const matched = pending.filter((p) => programVariantIds(p.program).some((v) => orderVariants.has(v)));
    const programs = [...new Set(matched.map((p) => p.programId))].sort((a, b) => a - b);
    if (programs.length === 0) return null;
    if (programs.length > 1) return { unmatched: { cause: "several_programs", programIds: programs } };
    return { programId: programs[0], personIds: matched.map((p) => p.personId) };
}

export const MEMBER_CODE_UNENTITLED = "The order used a program member discount code the household was not entitled to.";

/** Seats on this program's variants the order carries that nobody has spent yet. */
async function unspentOn(order: MirrorOrder, programId: number): Promise<number> {
    const program = await prisma.program.findUnique({ where: { id: programId }, select: { shopifyVariantId: true, claimantShopifyVariantId: true } });
    const variantIds = new Set(program ? programVariantIds(program) : []);
    const seats = (await mirror.orderLines(order.orderGid)).filter((l) => variantIds.has(l.variantId)).reduce((n, l) => n + l.currentQuantity, 0);
    return seats - (order.legacyId ? await seatsSpentBy(prisma, order.legacyId, programId) : 0);
}

/** Shared tail for both program-matching paths: judge, then activate through the one choke point. */
async function activateProgramFromOrder(order: MirrorOrder, programId: number, personIds: number[]): Promise<boolean> {
    const lines = await mirror.orderLines(order.orderGid);
    const checkoutSig = mirror.orderAttr(order, "CheckMeIn_Checkout_Sig");
    const entitlement = await orderEntitlesEnrollment({ ...order, lines, checkoutSig }, programId, personIds);
    const { activateProgramEnrollment, refuseReversedActivation } = await import("@/lib/programs/activateEnrollment");
    if (!entitlement.ok && entitlement.kind === "REVERSED_BEFORE_ACTIVATION" && order.legacyId) {
        await refuseReversedActivation(programId, personIds, order.legacyId);
        return true;
    }
    if (!entitlement.ok) {
        if (entitlement.spent) {
            logger.info(`[reconcile] program order ${order.legacyId} (program ${programId}): order already spent on earlier enrollments — not activated`);
        } else if (entitlement.kind) {
            logger.warn(`[reconcile] program order ${order.legacyId} not entitled (${entitlement.kind}, program ${programId}) — NOT activated`);
            // Every candidate child is raised, so none is left pending unnamed, and none reads as the answer.
            const named = entitlement.personId != null ? [entitlement.personId] : personIds.length ? personIds : [null];
            const evidence = named.length > 1
                ? `The order could be for any of ${named.length} children (${named.join(", ")}); which one it pays for is unknown.`
                : undefined;
            const why = entitlement.why ? await explain(entitlement.why) : undefined;
            const reason = [why, evidence].filter(Boolean).join(" ") || undefined;
            for (const personId of named) {
                await raisePaymentException(entitlement.kind, { shopifyOrderId: order.legacyId, programId, personId, ...(evidence && { evidence }), reason });
            }
        }
        return true;
    }
    if (entitlement.surplus) {
        await raisePaymentException(entitlement.surplus.kind, { shopifyOrderId: order.legacyId, programId, personId: entitlement.surplus.personId ?? personIds[0] ?? null, reason: await explain(entitlement.surplus.why) });
    }

    // Coupon entitlement, parity with the membership forward pass: the order
    // may well contain the program's product, but the member code on it is only honest
    // on the household it was minted for, settled through the program's coverage date.
    // This IS the money event for a missed webhook — same judgement the webhook makes,
    // asked once. None entitled → tell the board, do NOT activate.
    if (await unentitledMemberCodeUse(programId, personIds, order.discountCodes, order.legacyId ?? null)) {
        logger.warn(`[reconcile] program member discount code on non-member order ${order.legacyId} (program ${programId})`);
        await raisePaymentException("DISCOUNT_UNAUTHORIZED", { shopifyOrderId: order.legacyId, programId, personId: personIds[0] ?? null, reason: MEMBER_CODE_UNENTITLED });
        return true;
    }

    const res = await activateProgramEnrollment({ programId, personIds, shopifyOrderId: order.legacyId ?? "", lines, order: { ...order, lines, checkoutSig } });
    if (res.reversed) logger.warn(`[reconcile] program order ${order.legacyId} was reversed (program ${programId}) — NOT activated, raised to the board`);
    else logger.info(`[reconcile] recovered program payment: program ${programId} ← order ${order.legacyId} (${res.activatedCount} activated)`);
    return true;
}
