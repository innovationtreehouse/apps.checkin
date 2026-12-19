import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { withWebhook } from "@/lib/webhookAuth";
import { verifyShopifyHmac, type ShopifyHmacRejection } from "@/lib/signatureCompare";
import type { PaymentExceptionKind } from "@/lib/finance/reconcile/exceptions";
import { raiseReversalByOrderId, type RestockedLine } from "@/lib/finance/reconcile/reversals";
import { recordShopifyWebhookReceipt } from "@/lib/shopifyWebhookReceipt";
import prisma from "@/lib/prisma";
import { nudgeProgramStock } from "@/lib/shopify/stock";
import { parseCheckinAccountIds } from "@/lib/shopify/accountIds";

/**
 * Fast-path Shopify reversal webhooks — the low-latency complement to the daily
 * reconciler. Subscribed topics (register-shopify-webhook.ts):
 *   refunds/create        → REFUND
 *   orders/cancelled      → CANCELLED
 *   disputes/create       → CHARGEBACK (critical)
 *   disputes/update       → CHARGEBACK, unless the dispute is won
 *
 * Each maps the affected Shopify order id to the membership process / program
 * enrollment it activated and raises a PaymentException (board decides — we never
 * auto-revert access; a restocked seat a child still holds is taken back off sale,
 * see raiseReversalByOrderId). Whatever this drops, the daily reconciler still catches (within ~24h).
 * Same HMAC verify as the orders/paid route; the topic rides the x-shopify-topic
 * header.
 */

interface ReversalPayload {
    // orders/cancelled: the order object → id. refunds/create: the refund's id. refunds/create & disputes/*: order_id.
    id?: number | string;
    order_id?: number | string;
    // disputes/* only: needs_response, under_review, charge_refunded, accepted, won or lost.
    status?: string;
    // refunds/create only.
    refund_line_items?: {
        quantity?: number;
        restock_type?: string;
        line_item?: { variant_id?: number | string | null; quantity?: number; properties?: { name?: string; value?: unknown }[] };
    }[];
}

/** Children a line names in its CheckMeIn_Account_ID property (comma-joined ids, like the cart attribute). */
function linePersonIds(properties: { name?: string; value?: unknown }[] = []): number[] {
    const value = properties.find((p) => p.name === "CheckMeIn_Account_ID")?.value;
    if (value == null) return [];
    return parseCheckinAccountIds(String(value));
}

function restockedLines(payload: ReversalPayload): RestockedLine[] {
    return (payload.refund_line_items ?? [])
        .filter((l) => l.restock_type && l.restock_type !== "no_restock" && l.line_item?.variant_id != null)
        .map((l) => ({
            variantId: String(l.line_item?.variant_id),
            quantity: l.quantity ?? 1,
            lineQuantity: l.line_item?.quantity ?? 1,
            personIds: linePersonIds(l.line_item?.properties),
        }));
}

function logRejectedReversal(reason: ShopifyHmacRejection): void {
    if (reason === "signature mismatch") logger.error("Shopify reversal webhook signature mismatch.");
}

/**
 * Shopify restocks a refunded seat itself. On a program held at 0 with an
 * over-capacity shortfall, push now (in the background) so the shortfall takes
 * that seat back off sale instead of it selling until the daily heal.
 */
async function netRestockAgainstShortfall(restocked: RestockedLine[]): Promise<void> {
    if (restocked.length === 0) return;
    const programs = await prisma.program.findMany({
        where: { shopifyVariantId: { in: restocked.map((l) => l.variantId) }, shopifyStockCarry: { lt: 0 } },
        select: { id: true, shopifyVariantId: true },
    });
    for (const program of programs) {
        if (program.shopifyVariantId) await nudgeProgramStock({ id: program.id, shopifyVariantId: program.shopifyVariantId });
    }
}

const TOPIC_KIND: Record<string, PaymentExceptionKind> = {
    "refunds/create": "REFUND",
    "orders/cancelled": "CANCELLED",
    "disputes/create": "CHARGEBACK",
    "disputes/update": "CHARGEBACK",
};

export const POST = withWebhook({ provider: "shopify", verify: (req, rawBody) => verifyShopifyHmac(req, rawBody, "Shopify reversal webhook", logRejectedReversal) }, async (req, payload: ReversalPayload) => {
    const topic = req.headers.get("x-shopify-topic") ?? "";
    const kind = TOPIC_KIND[topic];
    // orders/cancelled sends the order (id); refunds/disputes send order_id.
    const orderId = topic === "orders/cancelled" ? payload.id : payload.order_id;

    let outcome: string;
    if (topic === "disputes/update" && payload.status === "won") {
        outcome = `${topic}: dispute on order ${orderId ?? "unknown"} won — nothing raised`;
        logger.info(`[SHOPIFY REVERSAL] ${outcome}`);
    } else if (!kind) {
        outcome = `unhandled topic ${topic} — ignored`;
        logger.info(`[SHOPIFY REVERSAL] ${outcome}`);
    } else if (orderId == null) {
        outcome = `${topic}: no order id in payload — ignored`;
        logger.warn(`[SHOPIFY REVERSAL] ${outcome}`);
    } else {
        const refundId = topic === "refunds/create" && payload.id != null ? String(payload.id) : null;
        const restocked = restockedLines(payload);
        const matched = await raiseReversalByOrderId(String(orderId), kind, restocked, refundId);
        await netRestockAgainstShortfall(restocked);
        outcome = matched
            ? `${topic}: raised ${kind} for order ${orderId}`
            : `${topic}: order ${orderId} not tied to any membership/enrollment yet — recorded`;
        logger.info(`[SHOPIFY REVERSAL] ${outcome}`);
    }

    await recordShopifyWebhookReceipt(req, payload, { hmacValid: true, outcome });
    return NextResponse.json({ success: true });
});
