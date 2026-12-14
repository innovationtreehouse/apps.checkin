import { NextResponse } from "next/server";
import { Webhook, WebhookVerificationError } from "svix";
import prisma from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { config } from "@/lib/config";
import { withWebhook } from "@/lib/webhookAuth";
import { canonicalizeEmail } from "@/lib/emailNormalize";
import { normalizeEmail } from "@/lib/prismaEmailNormalize";
import { markListBounced } from "@/lib/emailRecipients";

/**
 * Verify Resend's inbound webhook — signed via Svix (svix-id/svix-timestamp/
 * svix-signature headers) over the raw body. Config-not-set is a server error
 * (500); a missing/invalid signature is unauthorized (401) — same shape as the
 * Shopify HMAC / Zoho shared-secret verify fns.
 */
function verifyResendSignature(req: Request, rawBody: string): { ok: true } | { ok: false; status: number; error: string } {
    const secret = config.resendWebhookSecret();
    if (!secret) {
        logger.error("Resend webhook received but RESEND_WEBHOOK_SECRET is not configured.");
        return { ok: false, status: 500, error: "Configuration Error" };
    }

    const headers = {
        "svix-id": req.headers.get("svix-id") ?? "",
        "svix-timestamp": req.headers.get("svix-timestamp") ?? "",
        "svix-signature": req.headers.get("svix-signature") ?? "",
    };

    try {
        new Webhook(secret).verify(rawBody, headers);
        return { ok: true };
    } catch (err) {
        if (err instanceof WebhookVerificationError) {
            return { ok: false, status: 401, error: "Invalid signature" };
        }
        throw err; // unexpected — withWebhook's top-level catch logs + 500s it
    }
}

type ResendWebhookEvent = {
    type: string;
    data?: { to?: string | string[]; subject?: string; email_id?: string };
};

function toAddresses(data: ResendWebhookEvent["data"]): string[] {
    if (!data?.to) return [];
    return Array.isArray(data.to) ? data.to : [data.to];
}

/**
 * The people the reported address belongs to. Resend echoes back exactly the address sent, and
 * Person.email is stored normalized, so a normalized match is the person mailed; only with no such
 * match does the Gmail/+tag-aware canonical form (lib/emailNormalize) find a stored variant. Matching
 * exactly first keeps one bounce from flagging a different person whose address shares a canonical form.
 *
 * ponytail: the canonical fallback is an O(n) scan over people with an email set, no indexed
 * canonical column. Fine at this org's membership-list scale (bounce/complaint events are rare and
 * rate-limited); add an indexed column if the Person table grows large enough for this to show up.
 */
async function findPersonIdsByEmail(address: string): Promise<number[]> {
    const exact = await prisma.person.findMany({ where: { email: normalizeEmail(address) }, select: { id: true } });
    if (exact.length > 0) return exact.map((p) => p.id);
    const canonical = canonicalizeEmail(address);
    const people = await prisma.person.findMany({
        where: { email: { not: null } },
        select: { id: true, email: true },
    });
    return people.filter((p) => p.email && canonicalizeEmail(p.email) === canonical).map((p) => p.id);
}

/**
 * POST /api/webhooks/resend — Resend email-deliverability events.
 *
 *   email.bounced / email.complained → stamp Person.emailUndeliverableAt (flag). Nothing is sent to
 *                                      the address until it is corrected or the flag is cleared from
 *                                      System Status (lib/emailUndeliverable.ts); a delivery report
 *                                      never clears it, since it can arrive for an earlier send.
 *                                      A bounce for a role list's address on Settings → Email also marks
 *                                      that list bounced (lib/emailRecipients.ts) until the address is saved again.
 *   email.delivery_delayed           → log only, no flag (a delay isn't a broken address).
 *   anything else                    → acknowledged and ignored, so Resend stops retrying.
 *
 * An address with no matching Person no-ops cleanly (still 200s). A repeat report re-stamps the flag.
 */
export const POST = withWebhook({ provider: "resend", verify: verifyResendSignature }, async (_req, event: ResendWebhookEvent) => {
    const addresses = toAddresses(event.data);

    switch (event.type) {
        case "email.bounced":
        case "email.complained": {
            for (const address of addresses) {
                if (event.type === "email.bounced") await markListBounced(address);
                const ids = await findPersonIdsByEmail(address);
                if (ids.length === 0) continue;
                await prisma.person.updateMany({ where: { id: { in: ids } }, data: { emailUndeliverableAt: new Date() } });
            }
            return NextResponse.json({ ok: true });
        }
        case "email.delivery_delayed":
            logger.warn(`[RESEND WEBHOOK] Delivery delayed for ${addresses.join(", ") || "unknown address"}`);
            return NextResponse.json({ ok: true, ignored: "delivery_delayed" });
        default:
            return NextResponse.json({ ok: true, ignored: event.type });
    }
});
