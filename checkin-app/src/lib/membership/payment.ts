import prisma from "@/lib/prisma";
import { ServiceError } from "@checkin/component-kit";
import { PAYMENT_ERROR_STATUS } from "@/lib/domainErrorResponse";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { emailHouseholdLeadsDecision } from "@/lib/emailOutbox";
import { logBackendError, logger } from "@/lib/logger";
import { notifyBoardPaidReject } from "@/lib/membership/boardAlerts";
import { runClearanceStep } from "@/lib/membership/clearanceSteps";
import { config, DEV_MOCK_MEMBERSHIP_VARIANT_ID } from "@/lib/config";
import { systemActor, personOrSystemActor } from "@/lib/auditActor";
import { asHouseholdProcess, fromWhere } from "@/lib/membership/lifecycle";
import { setHouseholdStatus, raiseDeniedHouseholdActivity, type HouseholdStatus } from "@/lib/membership/householdStatus";
import { isOrderReversed } from "@/lib/finance/reconcile/exceptions";
import { recordUnreportedReversal } from "@/lib/finance/reconcile/liveOrder";
import { liveMembershipYear } from "@/lib/membership/renewal";
import { clearNotRenewingInTx } from "@/lib/membership/notRenewing";
import { endedPaymentPlanYearRefusal } from "@/lib/programYear";
import { orgToday } from "@/lib/appSettings";
import { householdHasDisputedCheck } from "@/lib/membership/checkStanding";
import type { Prisma } from "@/generated/prisma/client";
import { lockProcessRows } from "@/lib/lockOrder";

// Loaded on use: settleHouseholdBg imports review.ts, and a static import closes that cycle at load.
const settleModule = () => import("@/lib/membership/settleHouseholdBg");

/**
 * Payment phase (PENDING_PAYMENT -> ACTIVE).
 *
 * Every household pays through the live membership year's Shopify variant (a
 * MembershipYearVariant row). Volunteer households get the
 * board's discount code appended to that link so Shopify applies their discount
 * at checkout — our membership fee figures are only what applicants *see*. The membership
 * process id rides along as a cart attribute so the orders/paid webhook can
 * match the payment back to this application. Payment (orders/paid webhook) OR a
 * board manual-payment override both converge on activate(): one place
 * that flips the membership ACTIVE, records how, and sends one congrats email.
 */


export class PaymentError extends ServiceError {
    constructor(public readonly code: "not_found" | "wrong_phase" | "forbidden", message: string) {
        super(PAYMENT_ERROR_STATUS[code], message, code);
        this.name = "PaymentError";
    }
}

/**
 * Build the Shopify cart-permalink checkout link for a membership process. Both
 * tiers point at the same product variant; volunteers get `discount=<code>`
 * appended so Shopify applies their discount at checkout. The process id rides
 * along as a cart attribute (`attributes[Membership_Process_ID]`) so the
 * orders/paid webhook can match the payment back to this application.
 */
export function buildMembershipCheckoutUrl(
    storeDomain: string,
    variantId: string,
    processId: number,
    discountCode: string | null,
): string {
    const parts: string[] = [];
    if (discountCode) parts.push(`discount=${encodeURIComponent(discountCode)}`);
    parts.push(`attributes[Membership_Process_ID]=${processId}`);
    return `https://${storeDomain}/cart/${variantId}:1?${parts.join("&")}`;
}

/**
 * The variant a checkout sells on `today`, an org calendar day: the live year's row, else the dev mock
 * variant while the Shopify mock is active, else null. Never another year's row.
 */
export async function liveYearVariantId(boundary: Date | null | undefined, today: Date): Promise<string | null> {
    const year = liveMembershipYear(boundary, today);
    const row = year === null ? null : await prisma.membershipYearVariant.findUnique({ where: { membershipYear: year }, select: { shopifyVariantId: true } });
    return row?.shopifyVariantId ?? (config.shopifyMockActive() ? DEV_MOCK_MEMBERSHIP_VARIANT_ID : null);
}

/**
 * Resolve the membership fee amount and the Shopify checkout link for a process in
 * PENDING_PAYMENT. The link is built from SHOPIFY_STORE_DOMAIN + liveYearVariantId,
 * with the volunteer discount code appended for volunteer households. If the store
 * domain or variant isn't configured, returns the amount with a null link.
 */
export async function ensurePaymentLink(processId: number): Promise<{ amountCents: number; checkoutUrl: string | null }> {
    const proc = await prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
    if (!proc) throw new PaymentError("not_found", "Application not found.");
    if (proc.status !== "PENDING_PAYMENT") throw new PaymentError("wrong_phase", "This application is not awaiting payment.");

    const membership = await prisma.orgMembership.findUnique({ where: { id: asHouseholdProcess(proc).orgMembershipId }, select: { isVolunteerFamily: true } });
    if (!membership) throw new PaymentError("not_found", "Membership not found.");

    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 } });
    const amountCents = membership.isVolunteerFamily ? settings?.volunteerMembershipFeeCents ?? 0 : settings?.standardMembershipFeeCents ?? 0;

    const variantId = await liveYearVariantId(settings?.orgMembershipYearBoundary, await orgToday());
    const storeDomain = config.shopifyStoreDomain();
    if (!variantId || !storeDomain) return { amountCents, checkoutUrl: null };

    // Anyone holding this code can redeem it; reconciliation flags unentitled use afterwards.
    const discountCode = membership.isVolunteerFamily ? settings?.volunteerFamilyDiscountCode ?? null : null;
    return { amountCents, checkoutUrl: buildMembershipCheckoutUrl(storeDomain, variantId, processId, discountCode) };
}

/** Resolve the caller's household PENDING_PAYMENT process and ensure its payment link. */
export async function ensurePaymentLinkForUser(userId: number) {
    const user = await prisma.person.findUnique({ where: { id: userId }, select: { householdId: true } });
    if (!user?.householdId) throw new PaymentError("not_found", "You are not in a household.");
    const process = await prisma.orgMembershipProcess.findFirst({
        where: { orgMembership: { householdId: user.householdId }, status: "PENDING_PAYMENT" },
        orderBy: { id: "desc" },
    });
    if (!process) throw new PaymentError("wrong_phase", "No application is awaiting payment.");
    return ensurePaymentLink(process.id);
}

/**
 * `boundary` goes with `requireRequested`: the request's own year is then read
 * under the row lock and certified in place of `appliesToYear`.
 */
type SettleOpts = { via: "payment" | "manual"; actorId?: number; shopifyOrderId?: string; hasMembershipItem?: boolean; reason?: string; appliesToYear?: number | null; grantedYear?: number; requireRequested?: boolean; boundary?: Date | null };

/**
 * What a payment did. `noop` is a redelivery of the order already recorded;
 * every other non-settling outcome is money that landed on nothing awaiting it,
 * which the webhook and the reconciler raise for the board.
 */
export type ActivateOutcome =
    | "active"
    | "held"
    | "noop"
    | "paid_while_blocked"
    | "no_item"
    | "nothing_due"
    | "denied"
    | "refunded";

/**
 * The single payment path. Records the payment (paidAt + how), then gates on the
 * background check: if it has already cleared (bgClearedAt set), flip the
 * household ACTIVE and send one congrats email; otherwise hold the process at
 * PENDING_BG_CLEARANCE until two reviewers approve (review.ts › clearBackgroundCheck).
 * An application whose agreement is unsigned never activates here: it is held at
 * PENDING_EXTERNAL_ACTION, and signing it moves it on (external.ts › advanceExternalIfComplete).
 *
 * FOR UPDATE on the membership row, then the process row, in the order
 * lib/lockOrder.ts states, serializes against the review path's attest()
 * transaction and a board deny, and every status write is still conditional on
 * the status it read.
 *
 * - A board certify (via "manual") must find the process awaiting payment under
 *   the lock; otherwise it throws. With `requireRequested` it must also find the
 *   payment-plan request still open, and closes it in the write that settles, so
 *   a racing denial and this approval cannot both take effect.
 * - A refunded, cancelled or disputed order records nothing (`refunded`); the board is told.
 * - A DENIED household changes nothing; the board is told.
 * - BLOCKED records a real membership payment (stays BLOCKED, refund needed).
 * - A Shopify order without the membership product records nothing (`no_item`),
 *   so a later clearance can never activate an unpaid application.
 * - Any other paid order — duplicate, after certify, after close, before payment
 *   was due — records nothing and returns `nothing_due`.
 *
 * Recording a payment records the membership year it bought, on BLOCKED too: a
 * board reset and clearance can still activate that row.
 */
async function settle(
    processId: number,
    opts: SettleOpts,
): Promise<{ outcome: ActivateOutcome; householdId?: number; disputed?: boolean }> {
    if (opts.shopifyOrderId) await recordUnreportedReversal(opts.shopifyOrderId);
    // An application's membership is fixed at its creation, so this unlocked read stays true.
    const ref = await prisma.orgMembershipProcess.findUnique({ where: { id: processId }, select: { orgMembershipId: true } });
    const today = await orgToday();
    const result = await prisma.$transaction(async (tx) => {
        // Membership, then application: the order lib/lockOrder.ts states. The membership
        // lock keeps a deny from committing between the DENIED check and the payment write.
        const [membership] = ref?.orgMembershipId
            ? await tx.$queryRaw<{ householdId: number; status: HouseholdStatus }[]>`SELECT "householdId", status FROM "OrgMembership" WHERE id = ${ref.orgMembershipId} FOR UPDATE`
            : [];
        await lockProcessRows(tx, [processId]);
        const found = await tx.orgMembershipProcess.findUnique({ where: { id: processId } });
        if (!found) throw new PaymentError("not_found", "Application not found.");
        const process = asHouseholdProcess(found);
        if (!membership) throw new PaymentError("not_found", "Membership not found.");

        let appliesToYear = opts.appliesToYear ?? null;
        if (opts.via === "manual") {
            if (opts.requireRequested && !(process.isPaymentPlanRequested && process.status === "PENDING_PAYMENT")) {
                throw new PaymentError("wrong_phase", "No pending payment-plan request");
            }
            if (opts.requireRequested) {
                // A request with no stored year predates the column: it takes the live year and is never refused.
                appliesToYear = process.paymentPlanYear ?? liveMembershipYear(opts.boundary, today);
                const ended = endedPaymentPlanYearRefusal(process.paymentPlanYear, opts.boundary, today);
                if (ended) throw new PaymentError("wrong_phase", ended);
            }
            if (process.paidAt) throw new PaymentError("wrong_phase", "This application is already paid.");
            if (process.status !== "PENDING_PAYMENT") {
                throw new PaymentError("wrong_phase", "This application is not awaiting payment.");
            }
            if (membership.status === "DENIED") {
                throw new PaymentError("wrong_phase", "This household is denied. Restore it before recording a payment.");
            }
        }

        if (opts.shopifyOrderId && process.shopifyOrderId === opts.shopifyOrderId) return { outcome: "noop" as const };
        if (opts.shopifyOrderId && (await isOrderReversed(tx, opts.shopifyOrderId))) return { outcome: "refunded" as const };
        // DENIED before "already paid": any money reaching a denied household goes to the Board as DENIED activity.
        if (membership.status === "DENIED") return { outcome: "denied" as const, householdId: membership.householdId };
        if (process.paidAt || process.status === "ACTIVE") return { outcome: "nothing_due" as const };

        const now = new Date();
        const certificationNote = opts.via === "manual" && opts.reason && opts.reason.trim() !== "" ? opts.reason : undefined;
        const payMeta = {
            ...(opts.shopifyOrderId ? { shopifyOrderId: opts.shopifyOrderId } : {}),
            ...(opts.via === "manual" && opts.actorId ? { manualPaymentById: opts.actorId } : {}),
            ...(certificationNote ? { certificationNote } : {}),
        };
        const actor = personOrSystemActor(opts.actorId, "webhook:shopify-order");
        const missingItem = opts.via === "payment" && opts.hasMembershipItem === false;
        const closesRequest = opts.via === "manual" && opts.requireRequested === true;
        const approvalAudit = closesRequest ? { paymentPlanApproved: true, isPaymentPlanRequested: false } : {};
        const isGrant = opts.via === "manual" && opts.grantedYear !== undefined;
        const grantAudit = isGrant ? { grantedYear: opts.grantedYear, reason: opts.reason ?? null } : {};

        if (process.status === "BLOCKED") {
            // Checked before stamping paidAt: a board reset of a paid BLOCKED row
            // goes to PENDING_BG_CLEARANCE, and clearance would then activate it.
            if (missingItem) {
                await auditNoItem(tx, processId, "BLOCKED", opts.shopifyOrderId);
                return { outcome: "no_item" as const };
            }
            // Stays BLOCKED (stageEnteredAt untouched); refund needed.
            const { count } = await tx.orgMembershipProcess.updateMany({
                where: { id: processId, ...fromWhere("BLOCKED"), paidAt: null },
                data: { paidAt: now, appliesToYear, ...payMeta },
            });
            if (count === 0) return { outcome: "nothing_due" as const };
            await tx.auditLog.create({
                data: {
                    ...actor,
                    action: "EDIT",
                    tableName: "OrgMembershipProcess",
                    affectedEntityId: processId,
                    oldData: { status: "BLOCKED" },
                    newData: { status: "BLOCKED", via: opts.via, paid: true, refundNeeded: true },
                },
            });
            return { outcome: "paid_while_blocked" as const };
        }

        // A checkout link exists only at PENDING_PAYMENT; money for any other step was not due.
        if (process.status !== "PENDING_PAYMENT") return { outcome: "nothing_due" as const };

        // The order must contain the membership product, checked by variant id
        // (stable; the id the checkout link is built from), not by total. A board
        // certify has no order and is exempt.
        if (missingItem) {
            await auditNoItem(tx, processId, "PENDING_PAYMENT", opts.shopifyOrderId);
            return { outcome: "no_item" as const };
        }

        // Every adult's standing is re-read under the locks: a rejection since the check
        // was stamped holds the payment unactivated, and settle then blocks it.
        const disputed = !!process.bgClearedAt && (await householdHasDisputedCheck(tx, membership.householdId));
        // An unsigned application never activates: it is held at the agreement step, whose signing advances it.
        const unsigned = !process.contractSignedAt;
        const activating = !!process.bgClearedAt && !disputed && !unsigned;
        const heldAt = unsigned ? "PENDING_EXTERNAL_ACTION" : "PENDING_BG_CLEARANCE";
        if (activating) {
            const applied = await setHouseholdStatus(tx, process.orgMembershipId, {
                from: ["NONE", "REVOKED", "ACTIVE"],
                to: "ACTIVE",
                actor,
                reason: `application #${processId} paid (${opts.via}) with background check cleared`,
            });
            if (!applied) return { outcome: "denied" as const, householdId: membership.householdId };
        }
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: processId, ...fromWhere("PENDING_PAYMENT"), paidAt: null, ...(closesRequest ? { isPaymentPlanRequested: true } : {}) },
            // Leaving PENDING_PAYMENT ends any payment-plan request, approved or not.
            data: { paidAt: now, stageEnteredAt: now, appliesToYear, ...payMeta, status: activating ? "ACTIVE" : heldAt, isPaymentPlanRequested: false, ...(disputed ? { bgClearedAt: null } : {}) },
        });
        // Under the row lock the status can't have moved; if it did, roll the household write back.
        if (count === 0) throw new PaymentError("wrong_phase", "This application is not awaiting payment.");
        await tx.auditLog.create({
            data: {
                ...actor,
                action: "EDIT",
                tableName: "OrgMembershipProcess",
                affectedEntityId: processId,
                ...(isGrant ? { secondaryAffectedEntity: membership.householdId } : {}),
                oldData: { status: process.status },
                newData: activating
                    ? { status: "ACTIVE", via: opts.via, ...(certificationNote ? { certificationNote } : {}), ...approvalAudit, ...grantAudit }
                    : { status: heldAt, via: opts.via, paid: true, ...(unsigned ? { contractSigned: false } : {}), ...(disputed ? { bgCleared: false, reason: "a person in the household has a disputed background check" } : {}), ...(certificationNote ? { certificationNote } : {}), ...approvalAudit, ...grantAudit },
            },
        });
        // A joining application's activation makes the household a member again, which takes back a "won't renew" note.
        if (activating && process.kind === "INITIAL") {
            await clearNotRenewingInTx(tx, process.orgMembershipId, actor, `joining application #${processId} activated`);
        }
        return activating
            ? { outcome: "active" as const, householdId: membership.householdId, isInitial: process.kind === "INITIAL" }
            : { outcome: "held" as const, ...(disputed ? { householdId: membership.householdId, disputed } : {}) };
    });

    // Side effects outside the transaction: a slow/failed send must not roll back
    // the write, and only the call that actually recorded the change emits one.
    if (result.outcome === "active" && "isInitial" in result) {
        const { householdId, isInitial } = result;
        await afterActivationCommitted("congrats email", processId, householdId, () => sendCongrats(householdId, isInitial));
        // A brand-new (INITIAL) member just activated: open PERSON_BG for the
        // household's check-obligated adults, and the per-adult agreements. A failed
        // trigger becomes a stuck item on the Problems list.
        if (isInitial) {
            const asOf = new Date();
            await runClearanceStep("PERSON_BG_TRIGGER", { processId, householdId, shopifyOrderId: null, asOf });
            await runClearanceStep("PERSON_AGREEMENT_TRIGGER", { processId, householdId, shopifyOrderId: null, asOf });
        }
    }
    if (result.outcome === "denied") {
        await raiseDeniedHouseholdActivity({
            householdId: result.householdId!,
            processId,
            shopifyOrderId: opts.shopifyOrderId ?? null,
            what: `Shopify membership payment (order ${opts.shopifyOrderId || "?"}) on application #${processId}`,
        });
    }
    if (result.outcome === "paid_while_blocked") await notifyBoardPaidReject(processId);
    if ("disputed" in result && result.disputed && result.householdId !== undefined) {
        const { householdId } = result;
        await (await settleModule()).settleAfterEvent(householdId, "payment", {}, { processId });
    }
    return result;
}

/**
 * Runs a step whose failure must not change what the settlement reports: the payment
 * has committed, and a retry finds it already recorded, so a throw would only report a
 * saved payment as failed.
 */
async function afterActivationCommitted(step: string, processId: number, householdId: number, run: () => Promise<unknown>): Promise<void> {
    try {
        await run();
    } catch (error) {
        const context = { processId, householdId };
        logger.error(`activation ${step} failed:`, context, error);
        await logBackendError(error, `activation ${step}`, context);
    }
}

async function auditNoItem(tx: Prisma.TransactionClient, processId: number, status: "BLOCKED" | "PENDING_PAYMENT", shopifyOrderId?: string) {
    await tx.auditLog.create({
        data: {
            ...systemActor("webhook:shopify-order"),
            action: "EDIT",
            tableName: "OrgMembershipProcess",
            affectedEntityId: processId,
            oldData: { status },
            newData: { status, via: "payment", noMembershipItem: true, shopifyOrderId: shopifyOrderId ?? null },
        },
    });
}

/** Record a payment against a process (see settle). Returns the process row. */
export async function activate(
    processId: number,
    opts: SettleOpts,
) {
    await settle(processId, opts);
    return prisma.orgMembershipProcess.findUnique({ where: { id: processId } });
}

/**
 * Certify a payment plan and activate without a Shopify payment. Rejects (403) an
 * actor without the deciding role and the actor's own household; activate()
 * rejects (409) under the row lock unless the process is awaiting payment.
 * Records `year`, or with none the live year.
 * `requireRequested` makes this the decision on an open payment-plan request (see
 * settle), which records the request's stored year and refuses one that has ended.
 */
export async function certifyPaymentPlan(processId: number, actorId: number, opts?: { reason?: string; year?: number; requireRequested?: boolean }) {
    // A finance holder decides a payment-plan request; only the Board certifies any
    // other payment (a sysadmin is not enough). Checked here so every caller (grant,
    // renewal grant, payment-plan approve, certify-payment) is covered.
    const actor = await prisma.person.findUnique({
        where: { id: actorId },
        select: { isBoardMember: true, roles: { where: { role: "FINANCE" }, select: { role: true } } },
    });
    if (opts?.requireRequested) {
        if (!actor || actor.roles.length === 0) {
            throw new PaymentError("forbidden", "Only finance can decide a payment-plan request.");
        }
    } else if (!actor?.isBoardMember) {
        throw new PaymentError("forbidden", "Only a Board member can certify a payment.");
    }
    const process = await prisma.orgMembershipProcess.findUnique({ where: { id: processId }, select: { orgMembership: { select: { householdId: true } } } });
    if (!process) throw new PaymentError("not_found", "Application not found.");
    // No actor may certify (mark paid + activate) their own household's membership. No role bypasses this.
    if (await hasHouseholdConflict(prisma, actorId, process.orgMembership?.householdId)) {
        throw new PaymentError("forbidden", "You cannot certify your own household's membership — someone outside your household must.");
    }
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    const boundary = settings?.orgMembershipYearBoundary;
    const appliesToYear = opts?.year ?? liveMembershipYear(boundary, await orgToday());
    return activate(processId, { via: "manual", actorId, reason: opts?.reason, appliesToYear, grantedYear: opts?.year, requireRequested: opts?.requireRequested, boundary });
}

/** An order's membership line and the year it buys; the year is null when no boundary is set. */
export type MembershipLine = { appliesToYear: number | null };

/** Shopify path (webhook + reconcile): settle a paid order and say what it did. A null line means no membership product. */
export async function activateByProcessId(processId: number, shopifyOrderId: string, line: MembershipLine | null) {
    const { outcome } = await settle(processId, { via: "payment", shopifyOrderId, hasMembershipItem: line !== null, appliesToYear: line?.appliesToYear });
    return { outcome, process: await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }) };
}

/**
 * Send the one "your membership is active" email to a household's leads. A
 * renewal gets thanked for renewing — welcoming a family that has been here for
 * years reads as if we don't know them.
 */
export async function sendCongrats(householdId: number, isInitial: boolean) {
    await emailHouseholdLeadsDecision(householdId, isInitial ? "membership.welcome" : "membership.renewed", { actionLink: config.baseUrl() });
}
