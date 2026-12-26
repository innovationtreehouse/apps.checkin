import prisma from "@/lib/prisma";
import type { Prisma, Program } from "@/generated/prisma/client";
import { config } from "@/lib/config";
import { logger } from "@/lib/logger";
import { deliverOutbox, enqueueToList } from "@/lib/emailOutbox";
import { orgToday } from "@/lib/appSettings";
import { reportShopifyFailure } from "@/lib/shopify/client";
import { ensurePlaceNotice } from "@/lib/shopify/products";
import { setProgramProductOffSale } from "@/lib/shopify/stock";
import { isProgramStoreClosed } from "@/lib/programs/storeClosed";

// A week, less half a day so the daily run's start-time jitter can't push it to day 8.
const NOTIFY_AFTER_MS = 6.5 * 24 * 60 * 60 * 1000;

/** Programs whose effective off-sale date (offSaleAt, else startAt) is on or before `at`. */
const offSaleOnOrBefore = (at: Date) => ({
    OR: [{ offSaleAt: { lte: at } }, { offSaleAt: null, startAt: { lte: at } }],
});

/**
 * Ends every sale whose off-sale date has arrived: closes enrollment and stamps
 * saleEndedAt, which stops the restock +1. Only ever reduces visibility.
 * A program without a hidden reserved-seat product, which is how families who
 * claimed in time pay, keeps its public product; the admins are alerted once.
 */
async function endDueSales(now: Date, today: Date): Promise<number> {
    const due = await prisma.program.findMany({
        where: { saleEndedAt: null, phase: { not: "FINISHED" }, ...offSaleOnOrBefore(today) },
        select: { id: true, name: true, shopifyProductId: true, claimantShopifyVariantId: true },
    });
    let ended = 0;
    for (const program of due) {
        const { count } = await prisma.program.updateMany({
            where: { id: program.id, saleEndedAt: null },
            data: { enrollmentStatus: "CLOSED", saleEndedAt: now },
        });
        if (count === 0) continue;
        ended++;
        if (program.shopifyProductId && !program.claimantShopifyVariantId) {
            await reportShopifyFailure(
                "saleSweep.noClaimantProduct",
                new Error(`Program ${program.id} has no reserved-seat product`),
                { programId: program.id, shopifyProductId: program.shopifyProductId },
                `The sale for ${program.name} has ended, but its public store product was left on sale because the program has no reserved-seat product for families who already claimed a place. Create one with Sync to Shopify on the program page, then take the public product off sale in Shopify by hand.`,
            );
        }
    }
    return ended;
}

/**
 * Hides the public store product of every ended sale, or of every program while
 * the store is closed, that has a reserved-seat product and is not hidden yet.
 * productHiddenAt is stamped only after Shopify confirms, so a failed hide
 * (already alerted) is retried on the next run. A re-arm never re-lists the product.
 */
export async function hideEndedProducts(now: Date): Promise<number> {
    const ended = await isProgramStoreClosed() ? {} : { saleEndedAt: { not: null } };
    const owed = await prisma.program.findMany({
        where: { ...ended, productHiddenAt: null, phase: { not: "FINISHED" }, shopifyProductId: { not: null }, claimantShopifyVariantId: { not: null } },
        select: { id: true, shopifyProductId: true },
    });
    let hidden = 0;
    for (const program of owed) {
        if (!(await setProgramProductOffSale(program))) continue;
        const { count } = await prisma.program.updateMany({
            where: { id: program.id, productHiddenAt: null },
            data: { productHiddenAt: now },
        });
        hidden += count;
    }
    return hidden;
}

/** A program made free: no price and no variant, though it may still name the products it once sold. */
export const MADE_FREE: Prisma.ProgramWhereInput = {
    shopifyVariantId: null,
    claimantShopifyVariantId: null,
    AND: [
        { OR: [{ orgMemberPriceCents: null }, { orgMemberPriceCents: 0 }] },
        { OR: [{ nonOrgMemberPriceCents: null }, { nonOrgMemberPriceCents: 0 }] },
    ],
};

type StoreProducts = Pick<Program, "id" | "shopifyProductId" | "productHiddenAt" | "claimantShopifyProductId" | "claimantProductHiddenAt">;

/**
 * Takes a program's store products off sale, those not hidden yet. Each
 * product's stamp is set only after Shopify confirms; `confirmed` is false when
 * one was not.
 */
export async function hideBothProducts(program: StoreProducts, now: Date): Promise<{ hidden: number; confirmed: boolean }> {
    let hidden = 0;
    let confirmed = true;
    if (program.shopifyProductId && !program.productHiddenAt) {
        if (await setProgramProductOffSale(program)) {
            hidden += (await prisma.program.updateMany({ where: { id: program.id, productHiddenAt: null }, data: { productHiddenAt: now } })).count;
        } else confirmed = false;
    }
    if (program.claimantShopifyProductId && !program.claimantProductHiddenAt) {
        if (await setProgramProductOffSale({ shopifyProductId: program.claimantShopifyProductId })) {
            hidden += (await prisma.program.updateMany({ where: { id: program.id, claimantProductHiddenAt: null }, data: { claimantProductHiddenAt: now } })).count;
        } else confirmed = false;
    }
    return { hidden, confirmed };
}

/**
 * Takes both store products of every ended (FINISHED) program off sale, so an
 * ended program can't be paid for; the Board settles its unpaid claims by hand.
 * The same for a program made free. A failed hide (already alerted) is retried
 * on the next run. Nothing here re-lists either product.
 */
async function hideUnsellableProducts(now: Date): Promise<number> {
    const owed = await prisma.program.findMany({
        where: {
            AND: [
                { OR: [{ phase: "FINISHED" }, MADE_FREE] },
                { OR: [
                    { productHiddenAt: null, shopifyProductId: { not: null } },
                    { claimantProductHiddenAt: null, claimantShopifyProductId: { not: null } },
                ] },
            ],
        },
        select: { id: true, shopifyProductId: true, productHiddenAt: true, claimantShopifyProductId: true, claimantProductHiddenAt: true },
    });
    let hidden = 0;
    for (const program of owed) hidden += (await hideBothProducts(program, now)).hidden;
    return hidden;
}

/**
 * One week after a sale ends (saleEndedAt is stamped on the off-sale date's
 * daily run), emails the Board list the claims still unpaid — once
 * per program. The conditional claim on unpaidClaimsNotifiedAt and the email's
 * outbox row commit together, so a concurrent or repeated run is a no-op. A send
 * that fails, or a Board list that is unset, is a stuck item on the Problems list.
 */
async function notifyUnpaidClaims(now: Date): Promise<number> {
    const weekAgo = new Date(now.getTime() - NOTIFY_AFTER_MS);
    const due = await prisma.program.findMany({
        where: { saleEndedAt: { lte: weekAgo }, unpaidClaimsNotifiedAt: null },
        select: {
            id: true,
            name: true,
            participants: {
                where: { status: "PENDING" },
                select: { person: { select: { name: true } } },
                orderBy: { pendingSince: "asc" },
            },
        },
    });
    let notified = 0;
    for (const program of due) {
        const email = await prisma.$transaction(async (tx) => {
            const { count } = await tx.program.updateMany({
                where: { id: program.id, unpaidClaimsNotifiedAt: null },
                data: { unpaidClaimsNotifiedAt: now },
            });
            if (count === 0 || program.participants.length === 0) return null;
            return enqueueToList(tx, "board", "board.unpaidClaims", {
                programName: program.name,
                names: program.participants.map((p) => p.person.name ?? "Unnamed").join("\n"),
                actionLink: `${config.baseUrl()}/program-ops/programs/${program.id}`,
            });
        });
        if (email === null) continue;
        await deliverOutbox([email]);
        notified++;
    }
    return notified;
}

/**
 * Keeps the "buying this guarantees nothing" notice, under the organization's current
 * name, on both store products of every paid program that is not finished.
 */
async function ensurePlaceNotices(): Promise<number> {
    const programs = await prisma.program.findMany({
        where: {
            phase: { not: "FINISHED" },
            AND: [
                { OR: [{ orgMemberPriceCents: { gt: 0 } }, { nonOrgMemberPriceCents: { gt: 0 } }] },
                { OR: [{ shopifyProductId: { not: null } }, { claimantShopifyProductId: { not: null } }] },
            ],
        },
        select: { shopifyProductId: true, claimantShopifyProductId: true },
    });
    return ensurePlaceNotice(programs.flatMap((p) => [p.shopifyProductId, p.claimantShopifyProductId]).filter((id): id is string => id !== null));
}

/** Daily program-sale sweep. Idempotent; never throws. */
export async function runSaleSweep(now: Date = new Date()): Promise<{ salesEnded: number; productsHidden: number; unpaidNotified: number; noticesWritten: number } | { error: string }> {
    try {
        const salesEnded = await endDueSales(now, await orgToday(now));
        const productsHidden = await hideEndedProducts(now) + await hideUnsellableProducts(now);
        const unpaidNotified = await notifyUnpaidClaims(now);
        return { salesEnded, productsHidden, unpaidNotified, noticesWritten: await ensurePlaceNotices() };
    } catch (e) {
        logger.error("[sale-sweep] failed:", e);
        return { error: e instanceof Error ? e.message : String(e) };
    }
}
