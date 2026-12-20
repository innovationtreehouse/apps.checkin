import prisma from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { leadMembersWhere } from "@/lib/household/leads";
import { config, DEV_MOCK_MEMBERSHIP_VARIANT_ID } from "@/lib/config";
import { activateByProcessId, recordDeniedHouseholdOrder, type ActivateOutcome, type MembershipLine } from "@/lib/membership/payment";
import { liveMembershipYear } from "@/lib/membership/renewal";
import { orgToday } from "@/lib/appSettings";
import { raiseDeniedHouseholdActivity } from "@/lib/membership/householdStatus";
import * as mirror from "@/lib/shopifyRead/client";
import type { MirrorOrder } from "@/lib/shopifyRead/client";
import { enqueueBoardPaymentException } from "@/lib/membership/boardAlerts";
import { deliverOutbox } from "@/lib/emailOutbox";
import { lockOrderReversal, raisePaymentException, recordPaymentException, recordReversal } from "./exceptions";
import { lockProcessRows } from "@/lib/lockOrder";
import { recordNonPayingRow } from "@/lib/membership/paymentRows";
import { householdYear } from "@/lib/membership/lifecycle";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { isPaid, isReversed } from "./orderStatus";
import { explain, type Cause } from "./reasons";

/**
 * Raise what a membership payment's outcome needs the board to see. Shared by the
 * orders/paid webhook and the forward pass so a missed webhook raises the same row.
 * A DENIED household is raised inside activate() itself. `membershipYear` is the
 * year the order's membership line sells, when it is known.
 */
export async function raiseMembershipPaymentOutcome(
    outcome: ActivateOutcome,
    ref: { shopifyOrderId: string | null; processId: number; membershipYear?: number | null },
): Promise<void> {
    const { membershipYear, ...exceptionRef } = ref;
    if (outcome === "paid_while_blocked") return raisePaidWhileBlocked(exceptionRef);
    if (outcome === "nothing_due") {
        const settledBy = await howYearWasSettled(ref.processId);
        if (settledBy) {
            await raiseDuplicateMembershipPayment(exceptionRef, settledBy, membershipYear ?? null);
            return;
        }
        // Payment after close, or before payment was due.
        await raisePaymentException("UNMATCHED_ORDER", { ...ref, reason: await explain(await nothingDue(ref.processId)) });
        return;
    }
    if (outcome === "no_item") {
        await raisePaymentException("NO_ITEM", { ...ref, reason: NO_MEMBERSHIP_ITEM });
    } else if (outcome === "refunded") {
        await raisePaymentException("REVERSED_BEFORE_ACTIVATION", { ...ref, severity: "CRITICAL", reason: REVERSED_BEFORE_MEMBERSHIP });
    }
}

export const NO_MEMBERSHIP_ITEM = "The order is tied to a membership application but carries no membership product.";
export const REVERSED_BEFORE_MEMBERSHIP = "The order was refunded, cancelled or disputed before the membership activated.";

/** The nothing-due cause for an application, with its status now. */
export async function nothingDue(processId: number): Promise<Cause> {
    const process = await prisma.orgMembershipProcess.findUnique({ where: { id: processId }, select: { status: true } });
    return { cause: "nothing_due", processId, status: process?.status ?? "UNKNOWN" };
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

async function howYearWasSettled(processId: number): Promise<SettledBy | null> {
    const process = await prisma.orgMembershipProcess.findUnique({
        where: { id: processId },
        select: { paidAt: true, shopifyOrderId: true, manualPaymentById: true },
    });
    if (!process) return null;
    // A grant is a Board settlement that records the year it grants (payment.ts settle's grantAudit).
    const settlements = process.shopifyOrderId
        ? []
        : await prisma.auditLog.findMany({
              where: { tableName: "OrgMembershipProcess", affectedEntityId: processId, newData: { path: ["via"], equals: "manual" } },
              select: { newData: true },
          });
    const granted = settlements.some((a) => typeof a.newData === "object" && a.newData !== null && "grantedYear" in a.newData);
    return settledByFrom(process, granted);
}

/**
 * Raises a duplicate payment and, in the same transaction, records its order as a
 * non-paying payment row, unless the Board has already resolved that exception.
 */
async function raiseDuplicateMembershipPayment(ref: { shopifyOrderId: string | null; processId: number }, settledBy: SettledBy, membershipYear: number | null): Promise<void> {
    const orderId = ref.shopifyOrderId;
    let emails: number[];
    try {
        emails = await prisma.$transaction(async (tx) => {
            await lockProcessRows(tx, [ref.processId]);
            if (orderId) await lockOrderReversal(tx, orderId);
            const notice = await recordPaymentException(tx, "DUPLICATE_MEMBERSHIP_PAYMENT", {
                ...ref,
                evidence: DUPLICATE_MEMBERSHIP_EVIDENCE[settledBy],
                reason: DUPLICATE_MEMBERSHIP_WORDING[settledBy],
            });
            if (orderId) {
                const process = await tx.orgMembershipProcess.findUnique({ where: { id: ref.processId }, select: { id: true, kind: true, membershipYear: true } });
                const exception = await tx.paymentException.findFirst({ where: { kind: "DUPLICATE_MEMBERSHIP_PAYMENT", shopifyOrderId: orderId, personId: null }, select: { status: true } });
                if (process && exception && exception.status !== "RESOLVED") {
                    await recordNonPayingRow(tx, { processId: process.id, shopifyOrderId: orderId, membershipYear: membershipYear ?? householdYear(process), recordedAt: new Date(), refundOwedAt: null });
                }
            }
            return notice ? enqueueBoardPaymentException(tx, notice.kind, notice.severity, notice.exceptionId) : [];
        });
    } catch (e: unknown) {
        // Unique-index race (two runs, same order): the other run created the row and owes its email.
        if (isPrismaError(e, "P2002")) return;
        throw e;
    }
    await deliverOutbox(emails);
}

/**
 * Raised under the process lock settleHouseholdBg takes, so an application that has
 * since activated on this order, and owes no refund, never gets the problem.
 */
async function raisePaidWhileBlocked(ref: { shopifyOrderId: string | null; processId: number }): Promise<void> {
    const emails = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "OrgMembershipProcess" WHERE id = ${ref.processId} FOR UPDATE`;
        const process = await tx.orgMembershipProcess.findUnique({ where: { id: ref.processId }, select: { status: true, shopifyOrderId: true } });
        if (process?.status === "ACTIVE" && !!ref.shopifyOrderId && process.shopifyOrderId === ref.shopifyOrderId) return [];
        const notice = await recordPaymentException(tx, "PAID_WHILE_BLOCKED", { ...ref, reason: "The household paid while its application was blocked; the payment is recorded and a refund is likely needed." });
        return notice ? enqueueBoardPaymentException(tx, notice.kind, notice.severity, notice.exceptionId) : [];
    });
    await deliverOutbox(emails);
}

/**
 * Membership variant id → the year it sells: the ONE "is this line a membership?"
 * rule. Exported so matchAudit.ts consumes the same keys as the item gate; a variant
 * missed in a private copy would silently VANISH from the audit (filtered out in
 * SQL), not show as a gap. The dev-mock variant (when the Shopify mock is active)
 * sells the live year on the org calendar day of `paidAt` unless a row claims it.
 */
export async function membershipVariantYears(
    settings: { orgMembershipYearBoundary: Date | null } | null,
    paidAt: Date,
): Promise<Map<string, number | null>> {
    const rows = await prisma.membershipYearVariant.findMany({ select: { shopifyVariantId: true, membershipYear: true } });
    const years = new Map<string, number | null>(rows.map((r) => [r.shopifyVariantId, r.membershipYear]));
    if (config.shopifyMockActive() && !years.has(DEV_MOCK_MEMBERSHIP_VARIANT_ID)) {
        years.set(DEV_MOCK_MEMBERSHIP_VARIANT_ID, liveMembershipYear(settings?.orgMembershipYearBoundary, await orgToday(paidAt)));
    }
    return years;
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

export type ResolvedProcess = { id: number; orgMembershipId: number | null; awaiting: boolean } | "none" | { unmatched: Cause };

/**
 * Which membership process (if any) is this order paying for?
 *
 * Preferred: the `Membership_Process_ID` cart attribute the checkout link itself
 * set — mirrored on the order, and the exact same key the orders/paid webhook
 * credits. Exact, so no ambiguity.
 *
 * Fallback: customer email → household lead → the family's single PENDING_PAYMENT
 * process. Only reached for orders synced before attribute mirroring (note_attributes is
 * null on those). Fuzzier, so it refuses to guess: zero or several pending
 * processes resolve to "none"/"ambiguous" rather than picking one.
 *
 * Either way the caller checks the order contains a membership variant before
 * activating. Only PENDING_PAYMENT and BLOCKED
 * processes are `awaiting`; a paid order on any other process is raised, not recovered.
 */
export async function resolveMembershipProcess(order: Pick<MirrorOrder, "noteAttributes" | "customerEmail">): Promise<ResolvedProcess> {
    const raw = mirror.orderAttr(order, "Membership_Process_ID");
    if (raw) {
        const id = parseInt(raw, 10);
        if (isNaN(id)) return { unmatched: { cause: "membership_attr_unreadable" } }; // tagged as a membership order, but unusably
        const p = await prisma.orgMembershipProcess.findUnique({
            where: { id },
            select: { id: true, status: true, orgMembershipId: true },
        });
        // Attribute names a process that doesn't exist — forged/replayed/stale. Never guess.
        if (!p) return { unmatched: { cause: "membership_process_missing", processId: id } };
        // BLOCKED still takes the payment (recorded, refund needed). Any other status
        // means the money landed on nothing awaiting it.
        return { id: p.id, orgMembershipId: p.orgMembershipId, awaiting: p.status === "PENDING_PAYMENT" || p.status === "BLOCKED" };
    }

    const email = order.customerEmail?.toLowerCase().trim();
    if (!email) return "none";
    const leads = await prisma.person.findMany({ where: { email, ...leadMembersWhere() }, select: { householdId: true } });
    const householdIds = [...new Set(leads.map((l) => l.householdId))];
    if (householdIds.length === 0) return "none";

    const pending = await prisma.orgMembershipProcess.findMany({
        where: { orgMembership: { householdId: { in: householdIds } }, status: "PENDING_PAYMENT" },
        select: { id: true, orgMembershipId: true },
    });
    if (pending.length === 0) return "none"; // family has no membership awaiting payment.
    // Can't safely pick which one this paid for.
    if (pending.length > 1) return { unmatched: { cause: "membership_several_pending", processIds: pending.map((p) => p.id).sort((a, b) => a - b) } };
    return { ...pending[0], awaiting: true };
}

/** The Board recorded a refund of this order on this process (refund.ts writes the audit row). */
async function refundRecordedOn(processId: number, orderLegacyId: string): Promise<boolean> {
    const row = await prisma.auditLog.findFirst({
        where: {
            tableName: "OrgMembershipProcess",
            affectedEntityId: processId,
            oldData: { path: ["shopifyOrderId"], equals: orderLegacyId },
            newData: { path: ["refundRecorded"], equals: true },
        },
        select: { id: true },
    });
    return !!row;
}

/**
 * Try to attribute one mirror order to a membership process and act on it. Returns
 * true if the order was claimed (recovered or raised), false if it is not a
 * membership order (so a program pass may still claim it).
 */
export async function reconcileForwardMembership(order: MirrorOrder): Promise<boolean> {
    // Already recorded on a process? Then it is not a missed payment.
    if (order.legacyId) {
        const known = await prisma.orgMembershipProcess.findFirst({ where: { shopifyOrderId: order.legacyId }, select: { id: true } });
        if (known) return true;
    }

    const proc = await resolveMembershipProcess(order);
    if (proc === "none") return false; // not a membership order — a program pass may claim it.
    if ("unmatched" in proc) {
        await raisePaymentException("UNMATCHED_ORDER", { shopifyOrderId: order.legacyId, reason: await explain(proc.unmatched) });
        return true;
    }
    // Refunded off this process? A re-payment overwrites its shopifyOrderId, so the refund's audit row is the record.
    if (order.legacyId && (await refundRecordedOn(proc.id, order.legacyId))) return true;

    if (!proc.awaiting) {
        if (!isPaid(order)) return true;
        // Parity with settle(): money reaching a DENIED household goes to the Board as DENIED activity.
        const membership = proc.orgMembershipId
            ? await prisma.orgMembership.findUnique({ where: { id: proc.orgMembershipId }, select: { status: true, householdId: true } })
            : null;
        if (membership?.status === "DENIED") {
            if (order.legacyId) await recordDeniedHouseholdOrder(proc.id, order.legacyId);
            await raiseDeniedHouseholdActivity({
                householdId: membership.householdId,
                processId: proc.id,
                shopifyOrderId: order.legacyId || null,
                what: `Shopify membership payment (order ${order.legacyId || "?"}) on application #${proc.id}, found by the nightly reconcile`,
            });
        } else {
            await raiseMembershipPaymentOutcome("nothing_due", { shopifyOrderId: order.legacyId, processId: proc.id });
        }
        return true;
    }

    // Paid then reversed before we ever activated — keep it PENDING, tell the board.
    if (isReversed(order)) {
        if (order.legacyId) await recordReversal(order.legacyId, "REVERSED_BEFORE_ACTIVATION");
        await raisePaymentException("REVERSED_BEFORE_ACTIVATION", { shopifyOrderId: order.legacyId, processId: proc.id, severity: "CRITICAL", reason: REVERSED_BEFORE_MEMBERSHIP });
        return true;
    }
    if (!isPaid(order)) return true; // pending/authorized/etc — nothing to do yet, but it IS this family's order.

    // Membership-item gate, parity with the orders/paid webhook: recover only if the
    // order actually CONTAINS a membership product (its variant id), the same
    // membershipVariantYears the webhook builds — mirrored onto order lines. A variant
    // id is stable and can't drift; the order total never decides.
    const settings = await prisma.boardSettings.findUnique({
        where: { id: 1 },
        select: { orgMembershipYearBoundary: true, volunteerFamilyDiscountCode: true },
    });
    const variantYears = await membershipVariantYears(settings ?? null, order.processedAt ?? new Date());
    const line = findMembershipLine(variantYears, await mirror.orderLineVariantIds(order.orderGid));
    if (!line) {
        // Attributed to a pending process, paid, but no membership product on it (including an
        // order of only custom or deleted products) — the webhook's NO_ITEM case.
        await raisePaymentException("NO_ITEM", { shopifyOrderId: order.legacyId, processId: proc.id, reason: NO_MEMBERSHIP_ITEM });
        return true;
    }

    // Coupon entitlement: the item gate proves the order carries the membership product,
    // but not that the family was ALLOWED the code that priced it. Volunteer code on a
    // non-volunteer membership → tell the board and still activate, as the webhook does.
    const membership = proc.orgMembershipId
        ? await prisma.orgMembership.findUnique({ where: { id: proc.orgMembershipId }, select: { isVolunteerFamily: true } })
        : null;
    if (usesVolunteerCodeUnentitled(order, settings?.volunteerFamilyDiscountCode, membership?.isVolunteerFamily ?? false)) {
        logger.warn(`[reconcile] volunteer discount code on non-volunteer order ${order.legacyId} (process ${proc.id})`);
        await raisePaymentException("DISCOUNT_UNAUTHORIZED", { shopifyOrderId: order.legacyId, processId: proc.id, reason: VOLUNTEER_CODE_UNENTITLED });
    }

    // Recover: advance past the paid checkpoint, with the line found above — the order
    // contains a known membership variant and is matched to this specific pending
    // process (honest missed-webhook assumption; the reconciler is not the attack surface the public webhook is, and
    // it leaves a full AuditLog trail via activate()).
    const { outcome } = await activateByProcessId(proc.id, order.legacyId ?? "", line);
    logger.info(`[reconcile] recovered missed payment: process ${proc.id} ← order ${order.legacyId} (${outcome})`);
    await raiseMembershipPaymentOutcome(outcome, { shopifyOrderId: order.legacyId, processId: proc.id, membershipYear: line.appliesToYear });
    return true;
}
