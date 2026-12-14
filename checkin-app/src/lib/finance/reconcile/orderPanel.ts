import prisma from "@/lib/prisma";
import * as mirror from "@/lib/shopifyRead/client";
import type { MirrorOrder } from "@/lib/shopifyRead/client";

/** The cart attributes the app's checkout links set, in the order the panel lists them. */
export const CHECKOUT_ATTRIBUTES = ["Membership_Process_ID", "Program_ID", "CheckMeIn_Account_ID", "CheckMeIn_Checkout_Sig"] as const;
const SIGNATURE = "CheckMeIn_Checkout_Sig";

/** Most other orders listed for one variant; orders from the same buyer are always listed. */
const RELATED_BY_VARIANT_LIMIT = 10;

export interface OrderPanel {
    customerEmail: string | null;
    processedAt: Date | null;
    /** Present attributes only. The signature's value is null: present or absent, never its value. */
    attributes: { key: string; value: string | null }[];
    lines: { title: string | null; quantity: number; currentQuantity: number; variantId: string | null; sellsAs: string | null }[];
    relatedOrders: {
        legacyId: string | null;
        name: string | null;
        processedAt: Date | null;
        financialStatus: string | null;
        totalCents: number;
        totalRefundedCents: number;
        cancelledAt: Date | null;
        sameEmail: boolean;
        sameVariant: boolean;
    }[];
}

/** The order's checkout attributes the panel shows, with the signature's value withheld. */
export function panelAttributes(order: Pick<MirrorOrder, "noteAttributes">): OrderPanel["attributes"] {
    return CHECKOUT_ATTRIBUTES.flatMap((key) => {
        const attr = order.noteAttributes?.find((a) => a.key === key);
        if (!attr) return [];
        return [{ key, value: key === SIGNATURE ? null : attr.value }];
    });
}

/** What the app sells each variant as: a membership year or a program seat. */
async function variantNames(variantIds: string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (variantIds.length === 0) return names;
    const [years, programs] = await Promise.all([
        prisma.membershipYearVariant.findMany({ where: { shopifyVariantId: { in: variantIds } }, select: { shopifyVariantId: true, membershipYear: true } }),
        prisma.program.findMany({
            where: { OR: [{ shopifyVariantId: { in: variantIds } }, { claimantShopifyVariantId: { in: variantIds } }] },
            select: { name: true, shopifyVariantId: true, claimantShopifyVariantId: true },
        }),
    ]);
    for (const y of years) names.set(y.shopifyVariantId, `Membership ${y.membershipYear ?? "(current year)"}`);
    for (const p of programs) {
        if (p.shopifyVariantId) names.set(p.shopifyVariantId, p.name);
        if (p.claimantShopifyVariantId) names.set(p.claimantShopifyVariantId, `${p.name} (claimant seat)`);
    }
    return names;
}

/** Higher order ids first; Shopify numbers orders upward. */
const newestFirst = (a: { legacyId: string | null }, b: { legacyId: string | null }) =>
    (b.legacyId ?? "").localeCompare(a.legacyId ?? "", undefined, { numeric: true });

const emailKey = (email: string | null) => email?.trim().toLowerCase() || null;

/**
 * The panel for each order, keyed by legacy id: its lines, checkout attributes, buyer
 * email, and the other orders from that email or for a variant the app sells on it.
 */
export async function orderPanels(orders: MirrorOrder[]): Promise<Map<string, OrderPanel>> {
    const panels = new Map<string, OrderPanel>();
    if (orders.length === 0) return panels;

    const lines = await mirror.incomeOrderLines(orders.map((o) => o.orderGid));
    const names = await variantNames([...new Set(lines.flatMap((l) => (l.variantId ? [l.variantId] : [])))]);
    const knownVariants = [...names.keys()];
    const [byEmail, byVariant] = await Promise.all([
        mirror.ordersByCustomerEmails(orders.flatMap((o) => (o.customerEmail ? [o.customerEmail] : []))),
        mirror.ordersForVariants(knownVariants),
    ]);

    for (const order of orders) {
        if (!order.legacyId) continue;
        const own = lines.filter((l) => l.orderGid === order.orderGid);
        const ownVariants = new Set(own.flatMap((l) => (l.variantId && names.has(l.variantId) ? [l.variantId] : [])));
        const email = emailKey(order.customerEmail);
        const sameEmail = (o: { customerEmail: string | null }) => email !== null && emailKey(o.customerEmail) === email;

        const related = new Map<string, OrderPanel["relatedOrders"][number]>();
        for (const o of byEmail) {
            if (!o.legacyId || o.legacyId === order.legacyId || !sameEmail(o)) continue;
            related.set(o.legacyId, { ...relatedFields(o), sameEmail: true, sameVariant: false });
        }
        const variantMatches = byVariant
            .filter((o) => o.legacyId && o.legacyId !== order.legacyId && o.matchedVariantIds.some((v) => ownVariants.has(v)))
            .sort(newestFirst);
        let variantOnly = 0;
        for (const o of variantMatches) {
            const existing = related.get(o.legacyId!);
            if (existing) {
                existing.sameVariant = true;
            } else if (variantOnly < RELATED_BY_VARIANT_LIMIT) {
                related.set(o.legacyId!, { ...relatedFields(o), sameEmail: sameEmail(o), sameVariant: true });
                variantOnly++;
            }
        }

        panels.set(order.legacyId, {
            customerEmail: order.customerEmail,
            processedAt: order.processedAt,
            attributes: panelAttributes(order),
            lines: own.map((l) => ({
                title: l.title,
                quantity: l.quantity,
                currentQuantity: l.currentQuantity,
                variantId: l.variantId,
                sellsAs: l.variantId ? names.get(l.variantId) ?? null : null,
            })),
            relatedOrders: [...related.values()].sort(newestFirst),
        });
    }
    return panels;
}

function relatedFields(o: Pick<MirrorOrder, "legacyId" | "name" | "processedAt" | "financialStatus" | "totalCents" | "totalRefundedCents" | "cancelledAt">) {
    return {
        legacyId: o.legacyId,
        name: o.name,
        processedAt: o.processedAt,
        financialStatus: o.financialStatus,
        totalCents: o.totalCents,
        totalRefundedCents: o.totalRefundedCents,
        cancelledAt: o.cancelledAt,
    };
}
