import { NextResponse } from "next/server";
import { dollarsToCentsOrNull } from "@checkin/money";
import prisma from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { activateByProcessId } from "@/lib/membership/payment";
import { withWebhook } from "@/lib/webhookAuth";
import { verifyShopifyHmac } from "@/lib/signatureCompare";
import { activateProgramEnrollment, refuseReversedActivation } from "@/lib/programs/activateEnrollment";
import { unentitledMemberCodeUse } from "@/lib/programs/memberDiscountCode";
import { raisePaymentException } from "@/lib/finance/reconcile/exceptions";
import { findMembershipLine, membershipVariantYears, raiseMembershipPaymentOutcome } from "@/lib/finance/reconcile/membership";
import { isPaid } from "@/lib/finance/reconcile/orderStatus";
import { MEMBER_CODE_UNENTITLED } from "@/lib/finance/reconcile/program";
import { orderEntitlesEnrollment, type EntitlementOrder } from "@/lib/programs/orderEntitlement";
import { explain } from "@/lib/finance/reconcile/reasons";
import { returnTestOrderStock } from "@/lib/finance/reconcile/reversals";
import { isShopifyTestNotification, logRejectedShopifyWebhook, recordShopifyWebhookReceipt } from "@/lib/shopifyWebhookReceipt";
import { parseCheckinAccountIds } from "@/lib/shopify/accountIds";

interface ShopifyOrder {
    id?: number | string;
    note_attributes?: { name: string; value: string }[];
    /** `quantity` is the original count; `current_quantity` excludes units an edit or refund removed. */
    line_items?: { variant_id?: number | string; quantity?: number; current_quantity?: number | null; price?: string | null }[];
    financial_status?: string | null;
    cancelled_at?: string | null;
    processed_at?: string | null;
    /** Coupons applied at checkout — the program member-code entitlement check below. */
    discount_codes?: { code?: string }[];
    /** What the coupons took off the order. */
    total_discounts?: string | null;
}

// Shopify Webhook for `orders/paid`.
// Verifies HMAC signature, extracts custom attributes, and marks user as ACTIVE.
//
// ENV: this handler runs in ALL environments — dev/prod receive it from the real
// Shopify store; local receives it from the self-fired mock (/api/dev/shopify/orders-paid).
// The HMAC secret differs per env (config.shopifyWebhookSecret). The only env-branched
// logic is the synthetic dev-mock variant fallback, gated on config.shopifyMockActive()
// (⇔ CHECKIN_ENV=local) inside membershipVariantYears.
export const POST = withWebhook({ provider: "shopify", verify: (req, rawBody) => verifyShopifyHmac(req, rawBody, "Shopify webhook", logRejectedShopifyWebhook) }, async (req, order: ShopifyOrder) => {
        // Only a paid, unreversed orders/paid delivery moves anything. A reversed one is
        // left to the reconciler, which raises it against the pending record.
        // A refund moves financial_status off "paid", so no refund total is needed here.
        const facts: EntitlementOrder = {
            legacyId: order.id ? String(order.id) : null,
            financialStatus: order.financial_status ?? null,
            cancelledAt: order.cancelled_at ? new Date(order.cancelled_at) : null,
            totalRefundedCents: 0,
            discountCents: dollarsToCentsOrNull(order.total_discounts ?? undefined) ?? 0,
            lines: (order.line_items ?? []).map((li) => {
                const quantity = li.quantity ?? 1;
                return { variantId: String(li.variant_id), quantity, currentQuantity: li.current_quantity ?? quantity, ...(li.price && { unitPriceCents: dollarsToCentsOrNull(li.price) }) };
            }),
            checkoutSig: order.note_attributes?.find((a) => a.name === "CheckMeIn_Checkout_Sig")?.value ?? null,
        };
        const topic = req.headers.get("x-shopify-topic");
        if (topic !== "orders/paid" || !isPaid(facts)) {
            const outcome = `topic ${topic ?? "missing"}, financial_status ${order.financial_status ?? "missing"} — ignored`;
            logger.info(`[SHOPIFY WEBHOOK] order ${order.id ?? "?"}: ${outcome}`);
            await recordShopifyWebhookReceipt(req, order, { hmacValid: true, outcome });
            return NextResponse.json({ success: true });
        }

        // Shopify took stock for a test order; give it back, whatever the cart attributes say.
        if (facts.legacyId && isShopifyTestNotification(order)) await returnTestOrderStock(facts.legacyId, facts.lines);

        // Iterate through line items to find CheckMeIn_Account_ID and Program_ID
        // We set these custom attributes in the permalink URL:
        // https://[store].myshopify.com/cart/[VariantID]:1?attributes[CheckMeIn_Account_ID]=123&attributes[Program_ID]=456
        
        let accountIdStr = null;
        let programIdStr = null;
        let membershipProcessIdStr = null;

        // Custom attributes in Cart Permalinks are usually mapped to `note_attributes` on the Order
        if (order.note_attributes && Array.isArray(order.note_attributes)) {
            for (const attr of order.note_attributes) {
                if (attr.name === "CheckMeIn_Account_ID") accountIdStr = attr.value;
                if (attr.name === "Program_ID") programIdStr = attr.value;
                if (attr.name === "Membership_Process_ID") membershipProcessIdStr = attr.value;
            }
        }

        // Membership payment → settle the application. activateByProcessId checks
        // the order CONTAINS the membership product (by variant id, the id the
        // checkout link is built from), never by total. Every outcome other than
        // settling or a redelivery is raised for the board.
        //
        // Membership_Process_ID is customer-controlled: it names the process to credit and
        // proves nothing about who paid. The volunteer code isn't checked here; reconciliation flags it.
        let membershipOutcome: string | null = null;
        if (membershipProcessIdStr) {
            const processId = parseInt(membershipProcessIdStr, 10);
            const orderId = order.id ? String(order.id) : "";
            // Receipt outcome for the delivery log (settings → Shopify Webhook).
            let outcome = "invalid Membership_Process_ID — ignored";
            if (isShopifyTestNotification(order)) {
                // A test-mode order moves no money; it never settles a membership.
                outcome = `test order for process ${membershipProcessIdStr} — ignored`;
                logger.info(`[SHOPIFY WEBHOOK] Test order ${orderId || "?"} for membership process ${membershipProcessIdStr} — ignored`);
            } else if (!isNaN(processId)) {
                const settings = await prisma.boardSettings.findUnique({ where: { id: 1 } });
                const variantYears = await membershipVariantYears(settings, order.processed_at ? new Date(order.processed_at) : new Date());
                const line = findMembershipLine(variantYears, (order.line_items ?? []).map((li) => String(li.variant_id)));
                const result = await activateByProcessId(processId, orderId, line);
                await raiseMembershipPaymentOutcome(result.outcome, { shopifyOrderId: orderId || null, processId, membershipYear: line?.appliesToYear });
                outcome = `process ${processId}: ${result.outcome}`;
                logger.info(`[SHOPIFY WEBHOOK] Membership payment for process ${processId}: ${result.outcome}`);
            }
            membershipOutcome = outcome;
            // A mixed cart also carries program seats; fall through to settle them too.
            if (!(accountIdStr && programIdStr)) {
                await recordShopifyWebhookReceipt(req, order, { hmacValid: true, outcome });
                return NextResponse.json({ success: true });
            }
        }

        // Receipt outcome for the delivery log — the default also covers Shopify's
        // "Send test notification" sample order, which carries no cart attributes.
        let outcome = "no membership or program attributes — ignored";

        if (accountIdStr && programIdStr && isShopifyTestNotification(order)) {
            // A test-mode order moves no money; it never activates a seat (its stock was given back above).
            outcome = `test order for program ${programIdStr} — ignored`;
            logger.info(`[SHOPIFY WEBHOOK] Test order ${order.id ?? "?"} for program ${programIdStr} — ignored`);
        } else if (accountIdStr && programIdStr) {
            const personIds = parseCheckinAccountIds(accountIdStr);
            const programId = parseInt(programIdStr, 10);
            outcome = "invalid CheckMeIn_Account_ID or Program_ID — ignored";

            if (personIds.length > 0 && !isNaN(programId)) {
                // note_attributes are customer-controlled (set from the public cart
                // permalink), so the order itself must prove it pays for THIS program
                // and for every person it names — the same check the reconciler makes.
                const orderId = order.id ? String(order.id) : null;
                const entitlement = await orderEntitlesEnrollment(facts, programId, personIds);

                // Member-code entitlement, judged HERE because this is the money event:
                // the order check proves the order pays for these seats, this proves the
                // family was allowed the price it paid. Never re-asked later.
                const codes = (order.discount_codes ?? []).map((d) => String(d.code ?? ""));
                // Seats this order paid for beyond the pending enrollments go to the board,
                // whatever happens to the rest of the order.
                if (entitlement.ok && entitlement.surplus) {
                    await raisePaymentException(entitlement.surplus.kind, { shopifyOrderId: orderId, programId, personId: entitlement.surplus.personId ?? personIds[0] ?? null, reason: await explain(entitlement.surplus.why) });
                }
                if (!entitlement.ok && entitlement.kind === "REVERSED_BEFORE_ACTIVATION" && orderId) {
                    await refuseReversedActivation(programId, personIds, orderId);
                    outcome = `program ${programId}: order reversed before activation — raised, not activated`;
                } else if (!entitlement.ok && entitlement.spent) {
                    logger.info(`[SHOPIFY WEBHOOK] order ${orderId ?? "?"} already spent on earlier enrollments in program ${programId} — NOT activated`);
                    outcome = `program ${programId}: order already spent on earlier enrollments — not activated`;
                } else if (!entitlement.ok) {
                    logger.warn(`[SHOPIFY WEBHOOK] order ${orderId ?? "?"} does not entitle program ${programId} (${entitlement.kind}) — NOT activated`);
                    if (entitlement.kind) {
                        const reason = entitlement.why ? await explain(entitlement.why) : undefined;
                        await raisePaymentException(entitlement.kind, { shopifyOrderId: orderId, programId, personId: entitlement.personId ?? personIds[0] ?? null, reason });
                    }
                    outcome = entitlement.kind
                        ? `program ${programId}: ${entitlement.kind} — flagged, not activated`
                        : `program ${programId}: ${"nothingAwaiting" in entitlement ? "nothing awaiting payment" : "not paid"} — not activated`;
                } else if (await unentitledMemberCodeUse(programId, personIds, codes, orderId)) {
                    logger.warn(`[SHOPIFY WEBHOOK] Program member discount code on a non-member order ${orderId ?? "?"} (program ${programId}) — flagged, NOT activated`);
                    await raisePaymentException("DISCOUNT_UNAUTHORIZED", { shopifyOrderId: orderId, programId, personId: personIds[0] ?? null, reason: MEMBER_CODE_UNENTITLED });
                    outcome = `program ${programId}: unentitled member discount code — flagged, not activated`;
                } else {
                    // Shared choke point — same path the reconciler uses to recover a
                    // MISSED webhook (lib/programs/activateEnrollment). Idempotent; the
                    // inventory side effects are non-fatal (Shopify retries on a non-2xx).
                    const { activatedCount, reversed } = await activateProgramEnrollment({
                        programId,
                        personIds,
                        shopifyOrderId: orderId ?? "",
                        lines: facts.lines,
                        order: facts,
                    });

                    outcome = reversed
                        ? `program ${programId}: order reversed before activation — raised, not activated`
                        : `program ${programId}: activated ${activatedCount} of ${personIds.length} participant(s)${entitlement.surplus ? `; ${entitlement.surplus.kind} flagged` : ""}`;
                }
            }
        } else {
             logger.info(`[SHOPIFY WEBHOOK] Payload received but missing CheckMeIn_Account_ID or Program_ID attributes. Ignoring.`);
        }

        if (membershipOutcome) outcome = `${membershipOutcome}; ${outcome}`;

        // Always return 200 OK to Shopify to acknowledge receipt, even if missing attributes.
        await recordShopifyWebhookReceipt(req, order, { hmacValid: true, outcome });
        return NextResponse.json({ success: true });
});
