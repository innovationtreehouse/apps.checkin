import prisma from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { leadMembersWhere } from "@/lib/household/leads";
import { unentitledMemberCodeUse } from "@/lib/programs/memberDiscountCode";
import { orderEntitlesEnrollment, seatsSpentBy } from "@/lib/programs/orderEntitlement";
import { programVariantIds } from "@/lib/programs/variants";
import * as mirror from "@/lib/shopifyRead/client";
import type { MirrorOrder } from "@/lib/shopifyRead/client";
import { parseCheckinAccountIds } from "@/lib/shopify/accountIds";
import { raisePaymentException } from "./exceptions";
import { isPaid } from "./orderStatus";
import { explain, type Cause } from "./reasons";
import { coversMembershipOnly, MEMBERSHIP_BOUGHT_OUTSIDE_APP } from "./rules/membership";

/**
 * Program forward recovery: a paid order whose enrollments are still PENDING is a
 * missed webhook. Judged by orderEntitlesEnrollment, the same check the webhook
 * makes. Returns true if claimed.
 */
export async function reconcileForwardProgram(order: MirrorOrder): Promise<boolean> {
    if (order.legacyId) {
        const known = await prisma.programParticipant.findFirst({ where: { shopifyOrderId: order.legacyId }, select: { programId: true } });
        if (known) {
            if ((await unspentOn(order, known.programId)) <= 0) {
                // Raise only: the order already has a place, so its other programs are never activated here.
                if (isPaid(order)) await raiseUnclaimedSeats(order, mirror.orderAttr(order, "Program_ID") ? leftOnCheckoutOrder : leftBesideTakenPlace);
                return true;
            }
            // A hand match spent part of an order no checkout tied to anyone: nobody the app can
            // name holds the rest, so the Board places its seats. An order holds one such problem, so
            // it names every program with seats left.
            if (!mirror.orderAttr(order, "Program_ID")) {
                if (isPaid(order)) {
                    const left = await unclaimedSeatsOn(order);
                    const programId = (await firstWithoutPlace(order.legacyId, left)) ?? known.programId;
                    await raisePaymentException("UNCLAIMED_SEATS", { shopifyOrderId: order.legacyId, programId, reason: handMatchedSeatsLeft(left) });
                }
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
            if (isPaid(order)) await raiseUnmatchedOrder(order, { cause: "program_attrs_unreadable" });
            return true;
        }
        return activateProgramFromOrder(order, programId, ids);
    }

    // Fallback for orders without attributes: the purchaser (household lead) and
    // everyone in their household. Such an order carries no checkout signature, so the
    // shared check raises it for the board instead of activating. With no waiting place
    // to judge, program seats on it are raised as unclaimed; an order with no program
    // item (merch, a donation) passes untouched.
    if (!isPaid(order)) return false;
    const fallback = await fallbackProgramMatch(order);
    if (!fallback) return raiseUnclaimedSeats(order, boughtOutsideApp);
    if ("unmatched" in fallback) {
        await raiseUnmatchedOrder(order, fallback.unmatched);
        return true;
    }
    return activateProgramFromOrder(order, fallback.programId, fallback.personIds);
}

/**
 * Raise a program cause on the order as a whole. An order holds one such problem, so one
 * already raised for its unclaimed membership keeps saying so beside this cause.
 */
async function raiseUnmatchedOrder(order: MirrorOrder, cause: Cause): Promise<void> {
    const orderId = order.legacyId || order.orderGid;
    const why = await explain(cause);
    const membershipToo = await prisma.paymentException.findFirst({
        where: { kind: "UNMATCHED_ORDER", shopifyOrderId: orderId, personId: null, reason: { startsWith: MEMBERSHIP_BOUGHT_OUTSIDE_APP } },
        select: { id: true },
    });
    await raisePaymentException("UNMATCHED_ORDER", { shopifyOrderId: orderId, reason: membershipToo ? `${MEMBERSHIP_BOUGHT_OUTSIDE_APP} ${why}` : why });
}

type UnclaimedSeats = { programName: string; count: number };

const placesIn = (seats: UnclaimedSeats[]) =>
    seats.map((s) => `${s.count} ${s.count === 1 ? "place" : "places"} in ${s.programName}`).join(" and ");

/** Why a hand-matched order's left-over seats are the Board's to place. */
function handMatchedSeatsLeft(seats: UnclaimedSeats[]): string {
    return `The order was matched by hand and has seats left (${placesIn(seats)}), but no checkout ties them to anyone.`;
}

/** What the Board reads on a paid order whose program seats no waiting place accounts for. */
export function boughtOutsideApp(seats: UnclaimedSeats[]): string {
    return `The order bought ${placesIn(seats)} straight from the store, not through the app's checkout, and the app found no claimed place waiting for the buyer. Nobody was enrolled. If you know the family, have them claim a place in the app, then match this order to it by hand on the program's roster. Otherwise refund it in the store.`;
}

/** What the Board reads when one program's seats on a paid order are taken and another's are not. */
function leftBesideTakenPlace(seats: UnclaimedSeats[]): string {
    return `Someone already holds a place this order paid for. The order also paid for ${placesIn(seats)} that nobody has been enrolled in. If you know the family, have them claim a place in the app if they have none waiting, then match this order to it by hand on the program's roster. Otherwise refund that part of the order in the store.`;
}

/** As above, on an order the app's checkout made for another program: `refuseUnusableOrder` refuses to match it by hand. */
function leftOnCheckoutOrder(seats: UnclaimedSeats[]): string {
    return `Someone already holds a place this order paid for. The order also paid for ${placesIn(seats)} that nobody has been enrolled in. The app's checkout made this order for another program, so it can't be matched to these by hand. Refund that part of the order in the store. If the family wants a place, have them claim it and pay for it in the app.`;
}

/** Every program the order carries unspent seats for, by program id. */
async function unclaimedSeatsOn(order: MirrorOrder): Promise<(UnclaimedSeats & { programId: number })[]> {
    const lines = await mirror.orderLines(order.orderGid);
    if (lines.length === 0) return [];
    const variantIds = lines.map((l) => l.variantId);
    const programs = await prisma.program.findMany({
        where: { OR: [{ shopifyVariantId: { in: variantIds } }, { claimantShopifyVariantId: { in: variantIds } }] },
        select: { id: true, name: true, shopifyVariantId: true, claimantShopifyVariantId: true },
        orderBy: { id: "asc" },
    });
    const unclaimed: (UnclaimedSeats & { programId: number })[] = [];
    for (const program of programs) {
        const ids = programVariantIds(program);
        const seats = lines.filter((l) => ids.includes(l.variantId)).reduce((n, l) => n + l.currentQuantity, 0);
        const count = seats - (await seatsSpentBy(prisma, order.legacyId ?? order.orderGid, program.id));
        if (count > 0) unclaimed.push({ programId: program.id, programName: program.name, count });
    }
    return unclaimed;
}

/**
 * The first of these programs with no place recorded on the order. The match audit reads a
 * program with a place as claimed, so the order's one problem belongs on one without.
 */
async function firstWithoutPlace(shopifyOrderId: string, seats: { programId: number }[]): Promise<number | undefined> {
    const places = await prisma.programParticipant.findMany({ where: { shopifyOrderId }, select: { programId: true } });
    return seats.find((s) => !places.some((p) => p.programId === s.programId))?.programId;
}

/**
 * Raise one problem for the unspent program seats on a paid order, worded by `reasonFor`.
 * Seats another problem on this order covers, open or resolved, are left out. Raising again
 * only rewords this order's own open problem and moves it to a program still left.
 * The counts refresh only when the check reads the order again; a hand match does not refresh them.
 * Returns false when the order has no such seats.
 */
async function raiseUnclaimedSeats(order: MirrorOrder, reasonFor: (seats: UnclaimedSeats[]) => string): Promise<boolean> {
    const orderId = order.legacyId ?? order.orderGid;
    const unclaimed = await unclaimedSeatsOn(order);
    if (unclaimed.length === 0) return false;

    const raised = await prisma.paymentException.findMany({
        where: { shopifyOrderId: orderId, OR: [{ programId: { not: null } }, { kind: "UNMATCHED_ORDER", processId: null }] },
        select: { kind: true, programId: true, personId: true, reason: true },
    });
    const others = raised.filter((r) => !(r.kind === "UNCLAIMED_SEATS" && r.personId === null));
    // A problem naming no program covers the whole order, unless the membership pass raised it.
    if (others.some((r) => r.programId === null && !coversMembershipOnly(r.reason)) && !(await isMembershipUnmatched(order))) return true;
    const uncovered = unclaimed.filter((u) => !others.some((r) => r.programId === u.programId));
    if (uncovered.length === 0) return true;

    logger.warn(`[reconcile] paid order ${orderId} carries unclaimed seats (programs ${uncovered.map((u) => u.programId).join(", ")})`);
    const programId = (await firstWithoutPlace(orderId, uncovered)) ?? uncovered[0].programId;
    await raisePaymentException("UNCLAIMED_SEATS", { shopifyOrderId: orderId, programId, reason: reasonFor(uncovered) });
    return true;
}

/** The membership pass could not tell which application this order pays for, and raised that. */
async function isMembershipUnmatched(order: MirrorOrder): Promise<boolean> {
    const { resolveMembershipProcess } = await import("./membership");
    const proc = await resolveMembershipProcess(order);
    return proc !== "none" && "unmatched" in proc;
}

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
