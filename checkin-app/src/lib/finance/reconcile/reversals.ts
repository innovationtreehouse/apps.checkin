import prisma from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { systemActor } from "@/lib/auditActor";
import type { DbClient, TxClient } from "@/lib/db-client";
import { programVariantIds } from "@/lib/programs/variants";
import { adjustProgramInventory } from "@/lib/shopify/stock";
import { isSaleEnded, type SaleRow } from "@/lib/programs/saleState";
import * as mirror from "@/lib/shopifyRead/client";
import type { MirrorOrder } from "@/lib/shopifyRead/client";
import { recordBlockedStoreRefund, recordDeniedStoreRefund } from "@/lib/membership/refund";
import { ReviewError } from "@/lib/membership/review";
import { refundableApplication } from "@/lib/membership/lifecycle";
import { raisePaymentException, recordReversal, recordSettledPaymentException, type PaymentExceptionKind } from "./exceptions";
import { isFullyRefunded, isReversed } from "./orderStatus";
import { membershipVariantYears, usesVolunteerCodeUnentitled, VOLUNTEER_CODE_UNENTITLED } from "./membership";
import { formatCents } from "@checkin/money";
import { orgToday } from "@/lib/appSettings";

function classifyReversal(o: MirrorOrder, disputed: boolean): PaymentExceptionKind | null {
    if (o.cancelledAt) return "CANCELLED";
    if (disputed) return "CHARGEBACK";
    if (isReversed(o)) return "REFUND";
    return null;
}

/** The same string for every reversal kind, so a further refund on a cancelled or disputed order still reads as new. */
function reversalEvidence(o: MirrorOrder, disputes: number): string {
    return `refunded=${o.totalRefundedCents};disputes=${disputes};cancelled=${o.cancelledAt?.toISOString() ?? ""}`;
}

/** What the Board reads on a reversal; `o` is the mirror's order when the raiser has it. */
export function reversalReason(kind: PaymentExceptionKind, o?: MirrorOrder, disputes = 0): string {
    if (kind === "CANCELLED") return "Shopify shows the order cancelled after it paid for this.";
    if (kind === "CHARGEBACK") return `The buyer disputed the payment with their bank${disputes > 1 ? ` (${disputes} disputes)` : ""}.`;
    if (o && o.totalRefundedCents > 0) return `Shopify shows ${formatCents(o.totalRefundedCents)} refunded on the order after it paid for this.`;
    return "Shopify shows a refund on the order after it paid for this.";
}

/** A refunded order line Shopify put back in stock (refund_line_items with a restock_type other than no_restock). */
export interface RestockedLine {
    variantId: string;
    /** Seats this refund restocked. */
    quantity: number;
    /** Seats the order line bought. */
    lineQuantity: number;
    /** Children the line names in its CheckMeIn_Account_ID line property; empty when it names none. */
    personIds?: number[];
}

const DENIED_REFUND_NOTE = "Refund recorded on its own: the household is denied.";
const BLOCKED_REFUND_NOTE = "Refund recorded on its own: the application is blocked, so the refund was expected.";

/**
 * Fast-path entry for the reversal webhooks (refunds/create, orders/cancelled,
 * disputes/*): map a Shopify order id to the membership process and/or program
 * enrollment it activated and raise the given problem. Returns true if anything
 * matched. Shares the same idempotent raise as the daily reconciler. Only the
 * refunds/create payload says whether a refund restocked; the daily pass can't
 * see it and only flags. A REFUND that restocked public seats is settled per
 * program by settleRestockedSeats, once per refund id: Shopify redelivers
 * webhooks, and a second settlement would take the same seats back again.
 */
export async function raiseReversalByOrderId(
    orderLegacyId: string,
    kind: PaymentExceptionKind,
    restocked: RestockedLine[] = [],
    refundId: string | null = null,
): Promise<boolean> {
    // Restock rows land before the ledger row: a gate that sees the reversal also sees what it restocked.
    if (kind === "REFUND" && refundId) await recordRestock(refundId, orderLegacyId, restocked);
    await recordReversal(orderLegacyId, kind);
    let matched = false;
    const proc = await prisma.orgMembershipProcess.findFirst({ where: { shopifyOrderId: orderLegacyId }, select: { id: true, status: true, paidAt: true } });
    const settledNote = proc && kind === "REFUND" && (await mirrorShowsFullRefund(orderLegacyId)) ? await recordExpectedStoreRefund(proc.id, orderLegacyId) : null;
    if (proc && settledNote) {
        await recordSettledPaymentException("REFUND", { shopifyOrderId: orderLegacyId, processId: proc.id, reason: settledNote }, settledNote);
        matched = true;
    } else if (proc) {
        const waiting = !!proc.paidAt && awaitsCheck(proc.status);
        await raisePaymentException(kind, { shopifyOrderId: orderLegacyId, processId: proc.id, reason: reversalReason(kind), ...(waiting ? { severity: "CRITICAL" as const } : {}) });
        matched = true;
    }
    const enrolls = await prisma.programParticipant.findMany({
        where: { shopifyOrderId: orderLegacyId },
        select: { programId: true, personId: true, program: { select: { shopifyVariantId: true, claimantShopifyVariantId: true, startAt: true, offSaleAt: true, saleEndedAt: true } } },
    });
    for (const e of enrolls) {
        await raisePaymentException(kind, { shopifyOrderId: orderLegacyId, programId: e.programId, personId: e.personId, reason: reversalReason(kind) });
        matched = true;
    }
    if (kind === "REFUND" && refundId) {
        const programIds = new Set(enrolls.map((e) => e.programId));
        for (const programId of programIds) {
            const onProgram = enrolls.filter((e) => e.programId === programId);
            if (!(await claimRefundSettlement(refundId, programId))) continue;
            await settleRestockedSeats(orderLegacyId, programId, onProgram[0].program, onProgram.map((e) => e.personId), restocked);
        }
        await settleUnrecordedRestock(orderLegacyId, refundId, programIds, restocked);
    }
    return matched;
}

/** Seats on `program`'s public variant among these lines. */
function publicSeats(program: { shopifyVariantId: string | null }, lines: { variantId: string; quantity: number }[]): number {
    return lines.filter((l) => program.shopifyVariantId && l.variantId === program.shopifyVariantId).reduce((n, l) => n + l.quantity, 0);
}

/**
 * A restocking refund on an order no row records (withdrawn before it was paid, a
 * stranger's order, or a test order): its restocked public seats go back off sale
 * after the program's sale has ended, and always for a test order whose seats were
 * already given back. Otherwise they stay on sale, as no child holds them.
 */
async function settleUnrecordedRestock(orderLegacyId: string, refundId: string, recorded: Set<number>, restocked: RestockedLine[]): Promise<void> {
    if (restocked.length === 0) return;
    const programs = await prisma.program.findMany({
        where: { shopifyVariantId: { in: restocked.map((l) => l.variantId) }, id: { notIn: [...recorded] } },
        select: { id: true, shopifyVariantId: true, startAt: true, offSaleAt: true, saleEndedAt: true },
    });
    const today = await orgToday();
    for (const program of programs) {
        const testOrder = await testOrderStockReturned(orderLegacyId, program.id);
        if (!testOrder && !isSaleEnded(program, today)) continue;
        if (!(await claimRefundSettlement(refundId, program.id))) continue;
        const k = publicSeats(program, restocked);
        if (testOrder) {
            logger.info(`[reconcile] refund on test order ${orderLegacyId} restocked ${k} seat(s) of program ${program.id} already given back: taking them back off sale`);
            await adjustProgramInventory(program, -k, "refund-test-order", { deferred: true });
        } else {
            await takeBackAfterSale(orderLegacyId, program, k);
        }
    }
}

async function takeBackAfterSale(orderLegacyId: string, program: { id: number; shopifyVariantId: string | null }, k: number): Promise<void> {
    logger.warn(`[reconcile] refund on order ${orderLegacyId} restocked ${k} seat(s) of program ${program.id} after its sale ended: taking them back off sale`);
    await adjustProgramInventory(program, -k, "refund-after-sale", { deferred: true });
}

/** Whether returnTestOrderStock gave back this order's seats on this program. */
async function testOrderStockReturned(orderLegacyId: string, programId: number): Promise<boolean> {
    const returned = await prisma.testOrderStockReturn.findUnique({ where: { orderLegacyId_programId: { orderLegacyId, programId } }, select: { programId: true } });
    return returned !== null;
}

/**
 * Shopify takes stock for a test-mode order like any other, but a test order moves
 * no stock in the app's books: give back the public seats it took, less those an
 * earlier refund already restocked, once per order and program (Shopify redelivers
 * webhooks). The claimant variant tracks no stock.
 */
export async function returnTestOrderStock(orderLegacyId: string, lines: { variantId: string; quantity: number }[]): Promise<void> {
    if (lines.length === 0) return;
    const programs = await prisma.program.findMany({
        where: { shopifyVariantId: { in: lines.map((l) => l.variantId) } },
        select: { id: true, shopifyVariantId: true },
    });
    for (const program of programs) {
        const k = publicSeats(program, lines);
        if (k === 0) continue;
        if (!(await insertTestOrderStockReturn(prisma, orderLegacyId, program.id))) continue;
        const owed = k - await claimRecordedRestocks(orderLegacyId, program);
        logger.info(`[reconcile] test order ${orderLegacyId} took ${k} seat(s) of program ${program.id}: giving back ${owed}`);
        if (owed > 0) await adjustProgramInventory(program, owed, "test-order", { deferred: true });
    }
}

/** Claim a refund's restocked seats for a program; true when this call inserted the claim. */
export async function insertRefundSettlement(db: DbClient, refundId: string, programId: number): Promise<boolean> {
    const { count } = await db.refundRestockSettlement.createMany({ data: [{ refundId, programId }], skipDuplicates: true });
    return count === 1;
}

/** Claim a test order's seats for a program; true when this call inserted the claim. */
export async function insertTestOrderStockReturn(db: DbClient, orderLegacyId: string, programId: number): Promise<boolean> {
    const { count } = await db.testOrderStockReturn.createMany({ data: [{ orderLegacyId, programId }], skipDuplicates: true });
    return count === 1;
}

/**
 * Record a refund's restocked lines; true when this call recorded them. The lines
 * are written only with a newly inserted header, so run it in a transaction.
 */
export async function insertRestock(tx: TxClient, refundId: string, orderLegacyId: string, lines: { variantId: string; quantity: number }[]): Promise<boolean> {
    const { count } = await tx.refundRestock.createMany({ data: [{ refundId, orderLegacyId }], skipDuplicates: true });
    if (count === 0) return false;
    await tx.refundRestockLine.createMany({ data: lines.map((l) => ({ refundId, variantId: l.variantId, quantity: l.quantity })) });
    return true;
}

/**
 * Record that this refund's restock is being settled for this program; false when
 * an earlier delivery already did.
 *
 * ponytail: claimed before settling, so a crash mid-settlement never changes stock
 * twice but loses the settlement. A recorded enrollment still has its REFUND flag;
 * an unrecorded order or a test order leaves no flag.
 */
const claimRefundSettlement = (refundId: string, programId: number) => insertRefundSettlement(prisma, refundId, programId);

/**
 * Remember what a refund put back in stock, once per refund, so an activation that
 * arrives after the refund can take those seats back off sale.
 */
async function recordRestock(refundId: string, orderLegacyId: string, restocked: RestockedLine[]): Promise<void> {
    if (restocked.length === 0) return;
    await prisma.$transaction((tx) => insertRestock(tx, refundId, orderLegacyId, restocked));
}

/**
 * Claim this order's recorded refunds not yet settled on `program` and return the
 * public seats they restocked. Each refund is settled once per program, shared with
 * settleRestockedSeats.
 */
async function claimRecordedRestocks(orderLegacyId: string, program: { id: number; shopifyVariantId: string | null }): Promise<number> {
    const recorded = await prisma.refundRestock.findMany({
        where: { orderLegacyId },
        select: { refundId: true, lines: { select: { variantId: true, quantity: true } } },
    });
    const byRefund = new Map<string, number>();
    for (const refund of recorded) {
        for (const l of refund.lines) {
            if (l.variantId === program.shopifyVariantId) byRefund.set(refund.refundId, (byRefund.get(refund.refundId) ?? 0) + l.quantity);
        }
    }
    let k = 0;
    for (const [refundId, seats] of byRefund) {
        if (await claimRefundSettlement(refundId, program.id)) k += seats;
    }
    return k;
}

/**
 * Take back off sale the public seats a refund restocked on an order that was
 * refused activation. Returns the seats taken back.
 *
 * ponytail: reads only refunds already recorded; a refund webhook arriving after
 * the refusal finds no enrolled row, so its restock stays on sale while the sale is
 * open. The Board still has the CRITICAL flag.
 */
export async function takeBackRestockedSeats(orderLegacyId: string, program: { id: number; shopifyVariantId: string | null }): Promise<number> {
    if (!program.shopifyVariantId) return 0;
    const k = await claimRecordedRestocks(orderLegacyId, program);
    if (k === 0) return 0;
    logger.warn(`[reconcile] refunded order ${orderLegacyId} restocked ${k} seat(s) of program ${program.id} before activation: taking them back off sale, the board decides`);
    await adjustProgramInventory(program, -k, "refund-before-activation", { deferred: true });
    return k;
}

/**
 * Keep public stock equal to the seats children hold after a restocking refund.
 * Only public-variant lines count: the claimant variant tracks no stock, so its
 * restock puts nothing back on sale and stays flag-only. A refund removes nobody:
 * every child stays enrolled under their REFUND flag until the Board acts. Of the
 * k public seats Shopify restocked, a seat goes back on sale only when the order
 * ties it to a child who no longer holds it (every seat the order bought for the
 * program came back, or a fully restocked line names its children). Every other
 * seat is taken back off sale with -k. After the program's sale has ended every
 * restocked seat is taken back off sale: the off-sale rule wins over putting a
 * refunded seat back on sale.
 */
async function settleRestockedSeats(
    orderLegacyId: string,
    programId: number,
    program: { shopifyVariantId: string | null; claimantShopifyVariantId: string | null } & Pick<SaleRow, 'startAt' | 'offSaleAt' | 'saleEndedAt'>,
    personIds: number[],
    restocked: RestockedLine[],
): Promise<void> {
    const lines = restocked.filter((l) => program.shopifyVariantId && l.variantId === program.shopifyVariantId);
    const k = publicSeats(program, restocked);
    if (k === 0) return;

    // ponytail: the payload doesn't carry earlier refunds, so "every seat" compares
    // against what the order bought, not what is still unrefunded.
    const variantIds = new Set(programVariantIds(program));
    const seats = (await mirror.orderLines(`gid://shopify/Order/${orderLegacyId}`))
        .filter((l) => variantIds.has(l.variantId))
        .reduce((n, l) => n + l.quantity, 0);
    let held = 0;
    if (seats > 0 && k >= seats && personIds.length <= k) {
        for (const personId of personIds) held += await keepRefundedEnrollment(programId, personId, orderLegacyId);
    } else {
        for (const l of lines) {
            const named = [...new Set(l.personIds ?? [])].filter((id) => personIds.includes(id));
            if (l.quantity === l.lineQuantity && named.length === l.quantity) {
                for (const personId of named) held += await keepRefundedEnrollment(programId, personId, orderLegacyId);
            } else {
                held += l.quantity;
            }
        }
    }
    const variant = { id: programId, shopifyVariantId: program.shopifyVariantId };
    if (isSaleEnded(program, await orgToday())) {
        await takeBackAfterSale(orderLegacyId, variant, k);
        return;
    }
    if (held === 0) return;
    logger.warn(`[reconcile] refund on order ${orderLegacyId} restocked ${held} seat(s) of program ${programId} still held: taking them back off sale, the board decides who leaves`);
    await adjustProgramInventory(variant, -held, "refund-restocked", { deferred: true });
}

/**
 * A restocking refund on an enrollment removes nobody: the refund is raised for
 * the Board, which alone removes a paid place. Scoped to the refunded order, so a
 * row since re-paid on another order is left alone. Returns the seats to take back
 * off sale: 1 for an ACTIVE row, whose child still holds the seat; for a WITHDRAWN
 * row, 1 only when the withdrawal already put the seat back, so the restock would
 * offer it twice. A WITHDRAWN row is history: the refund is recorded against it.
 */
async function keepRefundedEnrollment(programId: number, personId: number, orderLegacyId: string): Promise<number> {
    const where = { programId, personId, shopifyOrderId: orderLegacyId };
    const withdrawn = await prisma.programParticipant.findFirst({ where: { ...where, status: "WITHDRAWN" } });
    if (withdrawn) {
        await prisma.auditLog.create({
            data: {
                ...systemActor("webhook:shopify-refund"),
                action: "EDIT",
                tableName: "ProgramParticipant",
                affectedEntityId: personId,
                secondaryAffectedEntity: programId,
                newData: { ...withdrawn, reason: `refund restocked the seat on order ${orderLegacyId} after withdrawal` },
            },
        });
        return withdrawn.seatTakenWithoutSaleAt ? 1 : 0;
    }
    const active = await prisma.programParticipant.count({ where: { ...where, status: "ACTIVE" } });
    return active > 0 ? 1 : 0;
}

/** The reason on a store refund the app could not record because the application's held step can't be read. */
export const HELD_STEP_UNKNOWN_REASON = "The store refunded this order, but the application's held step can't be read, so the refund was not recorded. The Board must record it once the step is fixed.";

/**
 * Records a denied household's store refund, as `recordDeniedStoreRefund` does. An
 * application whose held step can't be read is logged and reported as such, so one
 * row never stops the rest of the pass.
 */
async function recordDeniedStoreRefundOrReport(processId: number, orderLegacyId: string): Promise<"recorded" | "not_recorded" | "held_step_unknown"> {
    try {
        return (await recordDeniedStoreRefund(processId, orderLegacyId)) ? "recorded" : "not_recorded";
    } catch (e: unknown) {
        if (!(e instanceof ReviewError) || e.code !== "held_step_unknown") throw e;
        logger.error(`[reconcile] store refund on order ${orderLegacyId} not recorded: the held step of process ${processId} can't be read`);
        return "held_step_unknown";
    }
}

/**
 * Records a full store refund the application expects (denied household, or BLOCKED);
 * returns its settlement note, or null, and the caller raises the refund instead.
 */
async function recordExpectedStoreRefund(processId: number, orderLegacyId: string): Promise<string | null> {
    const denied = await recordDeniedStoreRefundOrReport(processId, orderLegacyId);
    if (denied === "recorded") return DENIED_REFUND_NOTE;
    if (denied === "held_step_unknown") return null;
    if (await recordBlockedStoreRefund(processId, orderLegacyId)) return BLOCKED_REFUND_NOTE;
    return null;
}

/**
 * Whether the mirror already shows the order fully refunded. The mirror can lag the
 * webhook; a refund it does not show yet is raised, and the daily pass records it.
 */
async function mirrorShowsFullRefund(orderLegacyId: string): Promise<boolean> {
    const [o] = await mirror.ordersByLegacyIds([orderLegacyId]);
    return !!o && isFullyRefunded(o);
}

/**
 * A full store refund on a DENIED household's paid application records itself; a
 * partial one stays with the Board. The daily pass for a refund whose webhook never
 * arrived, one the mirror did not yet show, or one that arrived before the denial.
 * Returns how many it raised, and the applications it recorded or raised, for the main pass to skip.
 */
async function recordDeniedStoreRefunds(): Promise<{ raised: number; handled: Set<number> }> {
    const procs = await prisma.orgMembershipProcess.findMany({
        where: { AND: [refundableApplication.where, { shopifyOrderId: { not: null }, orgMembership: { status: "DENIED" } }] },
        select: { id: true, shopifyOrderId: true, status: true },
    });
    const handled = new Set<number>();
    if (procs.length === 0) return { raised: 0, handled };
    const orders = await mirror.ordersByLegacyIds([...new Set(procs.map((p) => p.shopifyOrderId!))]);
    const byLegacy = new Map(orders.map((o) => [o.legacyId ?? "", o]));
    const disputes = await mirror.orderDisputeCounts(orders.map((o) => o.orderGid));
    let raised = 0;
    for (const proc of procs) {
        const o = byLegacy.get(proc.shopifyOrderId!);
        if (!o || classifyReversal(o, disputes.has(o.orderGid)) !== "REFUND") continue;
        const ref = { shopifyOrderId: proc.shopifyOrderId!, processId: proc.id, evidence: reversalEvidence(o, disputes.get(o.orderGid) ?? 0) };
        const reason = reversalReason("REFUND", o);
        await recordReversal(proc.shopifyOrderId!, "REFUND");
        if (isFullyRefunded(o)) {
            const outcome = await recordDeniedStoreRefundOrReport(proc.id, proc.shopifyOrderId!);
            // Not recorded when the Board recorded it first: paidAt is cleared, so the main pass does not read it.
            if (outcome === "recorded") {
                await recordSettledPaymentException("REFUND", { ...ref, reason: DENIED_REFUND_NOTE }, DENIED_REFUND_NOTE);
                handled.add(proc.id);
            } else if (outcome === "held_step_unknown") {
                await raisePaymentException("REFUND", { ...ref, reason: HELD_STEP_UNKNOWN_REASON, severity: "CRITICAL" });
                handled.add(proc.id);
                raised++;
            }
        } else {
            await raisePaymentException("REFUND", { ...ref, reason, ...(awaitsCheck(proc.status) ? { severity: "CRITICAL" as const } : {}) });
            handled.add(proc.id);
            raised++;
        }
    }
    return { raised, handled };
}

/**
 * Paid and still waiting on its check, so it must not activate, or paid and owed a
 * refund: the Board hears at once.
 */
function awaitsCheck(status: string): boolean {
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
const ITEM_AUDITED_STATUSES = new Set(["ACTIVE", "PENDING_BG_CLEARANCE", "PENDING_REFUND"]);

export async function reconcileReversals(): Promise<number> {
    const denied = await recordDeniedStoreRefunds();
    // Every recorded membership payment, whatever its step; a recorded refund has cleared paidAt.
    const procs = (await prisma.orgMembershipProcess.findMany({
        where: { shopifyOrderId: { not: null }, paidAt: { not: null } },
        select: { id: true, shopifyOrderId: true, orgMembershipId: true, status: true },
    })).filter((p) => !denied.handled.has(p.id));
    // A withdrawn row keeps its order, so a late reversal is raised against it.
    const enrolls = await prisma.programParticipant.findMany({
        where: { shopifyOrderId: { not: null }, status: { not: "PENDING" } },
        select: { programId: true, personId: true, shopifyOrderId: true, status: true },
    });

    const orderIds = [
        ...procs.map((p) => p.shopifyOrderId!),
        ...enrolls.map((e) => e.shopifyOrderId!),
    ];
    if (orderIds.length === 0) return denied.raised;

    const orders = await mirror.ordersByLegacyIds([...new Set(orderIds)]);
    const byLegacy = new Map(orders.map((o) => [o.legacyId ?? "", o]));
    const disputes = await mirror.orderDisputeCounts(orders.map((o) => o.orderGid));

    const settings = await prisma.boardSettings.findUnique({
        where: { id: 1 },
        select: { orgMembershipYearBoundary: true, volunteerFamilyDiscountCode: true },
    });
    const memberIds = procs.map((p) => p.orgMembershipId).filter((v): v is number => v != null);
    const members = memberIds.length
        ? await prisma.orgMembership.findMany({ where: { id: { in: memberIds } }, select: { id: true, isVolunteerFamily: true } })
        : [];
    const isVolunteerFamilyById = new Map(members.map((m) => [m.id, m.isVolunteerFamily]));
    const unreversedMembershipGids = procs
        .filter((p) => ITEM_AUDITED_STATUSES.has(p.status))
        .map((p) => byLegacy.get(p.shopifyOrderId!))
        .filter((o): o is MirrorOrder => !!o && !classifyReversal(o, disputes.has(o.orderGid)))
        .map((o) => o.orderGid);
    const membershipVariants = new Set((await membershipVariantYears(settings ?? null, new Date())).keys());
    const droppedMembership = await ordersDroppingMembershipLine([...new Set(unreversedMembershipGids)], membershipVariants);

    let raised = denied.raised;
    for (const proc of procs) {
        const o = byLegacy.get(proc.shopifyOrderId!);
        if (!o) continue; // pre-cutover / not yet mirrored — can't judge.
        let kind = classifyReversal(o, disputes.has(o.orderGid));
        // Judged by item, never by total.
        if (!kind && droppedMembership.has(o.orderGid)) {
            logger.warn(`[reconcile] activated order ${proc.shopifyOrderId} no longer carries the membership item (process ${proc.id})`);
            kind = "AMOUNT_MISMATCH";
        }
        if (!kind && ITEM_AUDITED_STATUSES.has(proc.status) && usesVolunteerCodeUnentitled(o, settings?.volunteerFamilyDiscountCode, isVolunteerFamilyById.get(proc.orgMembershipId ?? -1) ?? false)) {
            // Coupon entitlement, shared with the forward pass — and load-bearing here:
            // orders the webhook activated in real time never reach the forward pass
            // (already recorded on the process → early return), so this loop over
            // activated memberships is the daily audit that catches a volunteer code
            // a non-volunteer family redeemed. Order + volunteer flag already in hand.
            logger.warn(`[reconcile] volunteer discount code on non-volunteer activated order ${proc.shopifyOrderId} (process ${proc.id})`);
            kind = "DISCOUNT_UNAUTHORIZED";
        }
        if (kind) {
            const reversed = kind !== "AMOUNT_MISMATCH" && kind !== "DISCOUNT_UNAUTHORIZED";
            if (reversed) await recordReversal(proc.shopifyOrderId!, kind);
            const verdict = reversed ? membershipReversalVerdict(proc.status, kind, o) : "RAISE";
            if (verdict === "EXPECTED") {
                // False when the Board recorded it first: nothing is left to settle.
                if (await recordBlockedStoreRefund(proc.id, proc.shopifyOrderId!)) {
                    await recordSettledPaymentException("REFUND", { shopifyOrderId: proc.shopifyOrderId!, processId: proc.id, evidence: reversalEvidence(o, disputes.get(o.orderGid) ?? 0), reason: BLOCKED_REFUND_NOTE }, BLOCKED_REFUND_NOTE);
                }
                continue;
            }
            const waiting = verdict === "CRITICAL";
            const evidence = reversed ? reversalEvidence(o, disputes.get(o.orderGid) ?? 0) : undefined;
            const reason = kind === "AMOUNT_MISMATCH" ? MEMBERSHIP_LINE_DROPPED
                : kind === "DISCOUNT_UNAUTHORIZED" ? VOLUNTEER_CODE_UNENTITLED
                : reversalReason(kind, o, disputes.get(o.orderGid) ?? 0);
            await raisePaymentException(kind, { shopifyOrderId: proc.shopifyOrderId, processId: proc.id, evidence, reason, ...(waiting ? { severity: "CRITICAL" as const } : {}) });
            raised++;
        }
    }
    const unreversed = new Map<string, MirrorOrder>();
    for (const e of enrolls) {
        const o = byLegacy.get(e.shopifyOrderId!);
        if (!o) continue;
        // Money-out only. Member-code entitlement is NOT re-asked here: it was judged
        // when the money moved (webhook / forward pass), and this loop has no bound on
        // time — re-deriving it from live household state would raise a fresh flag on
        // every past member-priced order the morning after an ordinary deactivation.
        const kind = classifyReversal(o, disputes.has(o.orderGid));
        if (kind) {
            const count = disputes.get(o.orderGid) ?? 0;
            await raisePaymentException(kind, { shopifyOrderId: e.shopifyOrderId, programId: e.programId, personId: e.personId, evidence: reversalEvidence(o, count), reason: reversalReason(kind, o, count) });
            raised++;
        } else {
            unreversed.set(e.shopifyOrderId!, o);
        }
    }
    raised += await raiseUnderSeatedOrders(enrolls.filter((e) => e.status === "ACTIVE" && unreversed.has(e.shopifyOrderId!)), unreversed);
    return raised;
}

const MEMBERSHIP_LINE_DROPPED = "An edit took the membership product off this order after it paid for the membership.";

/**
 * Orders whose membership line an edit removed or took to zero: the mirror shows a
 * membership variant on the order, but no line still carrying one. An order the
 * mirror never showed a membership line on carries no evidence and is not judged.
 */
async function ordersDroppingMembershipLine(orderGids: string[], membershipVariants: Set<string>): Promise<Set<string>> {
    if (orderGids.length === 0 || membershipVariants.size === 0) return new Set();
    const carrying = new Set(
        (await mirror.incomeOrderLines(orderGids))
            .filter((l) => l.variantId !== null && membershipVariants.has(l.variantId) && l.currentQuantity > 0)
            .map((l) => l.orderGid),
    );
    const dropped = new Set<string>();
    for (const gid of orderGids) {
        if (carrying.has(gid)) continue;
        if ((await mirror.orderLineVariantIds(gid)).some((v) => membershipVariants.has(v))) dropped.add(gid);
    }
    return dropped;
}

/**
 * An unreversed program order edited down to fewer seats than the people ACTIVE on
 * it: someone holds a seat the order no longer pays for. Raised once per order and
 * program as AMOUNT_MISMATCH, against its lowest-id holder; nobody is removed, as the
 * order cannot say which seat it dropped. An order with no mirrored line variant ids
 * carries no seat evidence and is not judged.
 */
async function raiseUnderSeatedOrders(
    enrolls: { programId: number; personId: number; shopifyOrderId: string | null }[],
    orders: Map<string, MirrorOrder>,
): Promise<number> {
    if (enrolls.length === 0) return 0;
    const lines = await mirror.incomeOrderLines([...orders.values()].map((o) => o.orderGid));
    const linesByGid = new Map<string, { variantId: string; currentQuantity: number }[]>();
    for (const l of lines) {
        if (!l.variantId) continue;
        linesByGid.set(l.orderGid, [...(linesByGid.get(l.orderGid) ?? []), { variantId: l.variantId, currentQuantity: l.currentQuantity }]);
    }
    const programs = await prisma.program.findMany({
        where: { id: { in: [...new Set(enrolls.map((e) => e.programId))] } },
        select: { id: true, shopifyVariantId: true, claimantShopifyVariantId: true },
    });
    const variantsByProgram = new Map(programs.map((p) => [p.id, new Set(programVariantIds(p))]));

    const holders = new Map<string, { orderId: string; programId: number; personIds: number[] }>();
    for (const e of enrolls) {
        const key = `${e.shopifyOrderId}:${e.programId}`;
        const group = holders.get(key) ?? { orderId: e.shopifyOrderId!, programId: e.programId, personIds: [] };
        group.personIds.push(e.personId);
        holders.set(key, group);
    }

    let raised = 0;
    for (const { orderId, programId, personIds } of holders.values()) {
        const orderLines = linesByGid.get(orders.get(orderId)!.orderGid);
        if (!orderLines) continue;
        const variants = variantsByProgram.get(programId) ?? new Set<string>();
        const seats = orderLines.filter((l) => variants.has(l.variantId)).reduce((n, l) => n + l.currentQuantity, 0);
        if (seats >= personIds.length) continue;
        logger.warn(`[reconcile] program order ${orderId} pays for ${seats} seat(s) of program ${programId} but ${personIds.length} people hold them — raised, nobody removed`);
        const reason = `The order now pays for ${seats} seat${seats === 1 ? "" : "s"}, but ${personIds.length} people hold seats on it; nobody was removed.`;
        await raisePaymentException("AMOUNT_MISMATCH", { shopifyOrderId: orderId, programId, personId: Math.min(...personIds), evidence: `seats=${seats}`, reason });
        raised++;
    }
    return raised;
}
