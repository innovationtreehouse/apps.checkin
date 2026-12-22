import crypto from "crypto";
import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { createClaimantProduct, createShopifySingleVariantProgram, programProductHandle } from "@/lib/shopify/products";
import { setProgramInventory, STOCK_BOOKKEEPING_RESET, syncProgramPrice } from "@/lib/shopify/stock";
import { countStockTakenSeats } from "@/lib/program/capacity";
import { fullPriceToSave, isProgramCheckoutBroken } from "@/lib/programCheckout";
import { isProgramStoreClosed } from "@/lib/programs/storeClosed";
import { isSaleEnded } from "@/lib/programs/saleState";
import { SYNC_CLAIM_STALE_MS } from "@/lib/programs/syncClaim";
import { logBackendError } from "@/lib/logger";
import { apiError } from "@/lib/api-response";
import { isComponentHttpError, parseId } from "@checkin/component-kit";
import { orgToday } from "@/lib/appSettings";
import { REMINDERS_FIRST } from "@/lib/programs/reservationRules";

// Board repair/backfill: mints whichever of the program's two Shopify products is
// missing — the public variant (a program priced after create, since PATCH never
// mints variants) and the hidden claimant "reserved seat" product (programs made
// before it existed). Idempotent: a fully configured or free program is a 400.
// Mirrors the creation calls so the local mock branch (config.shopifyMockActive) works too.
export const POST = withAuth({ roles: ['isSysadmin', 'isBoardMember'] }, async (_req, auth, ctx: { params: Promise<{ id: string }> }) => {
    const { id } = await ctx.params;
    let programId: number;
    try {
        programId = parseId(id, "program ID");
    } catch (error) {
        if (isComponentHttpError(error)) return apiError(error.message, error.status);
        throw error;
    }

    // One sync per program at a time, claimed on the row so no transaction stays open
    // across the Shopify calls. Products are created under a stable handle, so a run
    // that dies after Shopify created one hands it to the next run instead of a duplicate.
    const token = crypto.randomUUID();
    const now = new Date();
    const { count: claimed } = await prisma.program.updateMany({
        where: {
            id: programId,
            OR: [{ shopifySyncStartedAt: null }, { shopifySyncStartedAt: { lt: new Date(now.getTime() - SYNC_CLAIM_STALE_MS) } }],
        },
        data: { shopifySyncStartedAt: now, shopifySyncToken: token },
    });
    if (claimed !== 1) {
        const exists = await prisma.program.findUnique({ where: { id: programId }, select: { id: true } });
        return exists
            ? apiError("A Shopify sync for this program is already running.", 409)
            : apiError("Program not found", 404);
    }

    try {
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        if (program.reservationsEnabled && !program.confirmationRemindersSetAt) return apiError(REMINDERS_FIRST, 409);

        // The store sells at the full price; the member price is never sent to it.
        // A full price filled in here is saved with the product ids, so a failed Shopify call saves neither.
        const basePriceCents = fullPriceToSave(program);
        const priceFilled = basePriceCents !== program.nonOrgMemberPriceCents;
        const needsPublic = isProgramCheckoutBroken(program);
        const needsClaimant = !!basePriceCents && basePriceCents > 0 && !program.claimantShopifyVariantId;
        if (!needsPublic && !needsClaimant) {
            return apiError("Program checkout is already configured (or the program is free).", 400);
        }
        if (!basePriceCents || basePriceCents <= 0) {
            return apiError("Set a full price before syncing to Shopify; the Treehouse Member price is never sent to the store.", 400);
        }

        // An ended sale or program never goes back on sale: its public item is created hidden, with no stock.
        const ended = program.phase === "FINISHED" || isSaleEnded(program, await orgToday());
        const publicData = needsPublic && basePriceCents
            ? await createShopifySingleVariantProgram(program.name, basePriceCents, program.maxParticipants, programProductHandle(program, "public"), !ended && !(await isProgramStoreClosed()))
            : null;
        if (needsPublic && !publicData) {
            return apiError("Shopify sync failed or is not configured. Check Shopify credentials.", 502);
        }
        const claimantData = needsClaimant
            ? await createClaimantProduct(program.name, basePriceCents, programProductHandle(program, "claimant"))
            : null;
        if (!publicData && !claimantData) {
            return apiError("Shopify reserved-seat product creation failed or is not configured. Check Shopify credentials.", 502);
        }

        // A program made free and priced again gets its old public product back, which is still hidden.
        const stillHidden = !!publicData && !!program.productHiddenAt && publicData.shopifyProductId === program.shopifyProductId;
        const updated = await prisma.$transaction(async (tx) => {
            const { count } = await tx.program.updateMany({
                where: { id: programId, shopifySyncToken: token },
                // A new public variant starts its stock bookkeeping afresh.
                data: {
                    ...(priceFilled && { nonOrgMemberPriceCents: basePriceCents }),
                    ...publicData, ...claimantData, ...(publicData && STOCK_BOOKKEEPING_RESET),
                    ...(publicData && ended && { productHiddenAt: new Date() }),
                    ...(publicData && !ended && program.productHiddenAt && !stillHidden && { productHiddenAt: null }),
                    ...(claimantData && program.claimantProductHiddenAt && { claimantProductHiddenAt: null }),
                    shopifySyncStartedAt: null, shopifySyncToken: null,
                },
            });
            if (count !== 1) return null;
            const row = await tx.program.findUniqueOrThrow({ where: { id: programId } });
            await tx.auditLog.create({
                data: {
                    actorId: auth.user.id,
                    action: 'EDIT',
                    tableName: 'Program',
                    affectedEntityId: row.id,
                    oldData: program,
                    newData: row,
                },
            });
            return row;
        });
        // The claim went stale and another run took it; that run records the same products.
        if (!updated) return apiError("This Shopify sync was taken over by another run. Reload to see its result.", 409);

        const publicCreated = !!publicData;
        const claimantFailed = needsClaimant && !claimantData;

        // After the sync's transaction commits: the stock writer updates this Program row itself.
        // A new capped variant starts sold out (0 available); lift it to capacity less the seats already taken.
        const max = updated.maxParticipants;
        const stockOk = !publicCreated || max === null || ended
            || await setProgramInventory(updated, async (db) => max - await countStockTakenSeats(programId, db), "initial-stock");

        // A variant linked by hand, or a product found under its handle, may carry another price.
        const priceOk = await syncProgramPrice(updated, basePriceCents);

        const warning = claimantFailed
            ? "Public product created, but the reserved-seat product failed; checkout uses the public variant until you retry."
            : !stockOk
                ? "Public product created, but setting its Shopify stock failed, so it may show as sold out. Check System Status > Link Status."
                : !priceOk
                    ? "Shopify checkout is set up, but the Shopify price is out of date — the sysadmin list has been emailed. Set the price by hand in Shopify on both the public and reserved-seat products."
                    : stillHidden && !ended
                        ? "Shopify checkout is set up. The public store product stays hidden: re-list it in Shopify by hand if it should sell there."
                        : undefined;
        return NextResponse.json({ success: true, program: updated, ...(warning && { warning }) });
    } catch (error) {
        await logBackendError(error, "POST /api/programs/[id]/sync-shopify");
        return apiError("Failed to sync program to Shopify", 500);
    } finally {
        await prisma.program.updateMany({
            where: { id: programId, shopifySyncToken: token },
            data: { shopifySyncStartedAt: null, shopifySyncToken: null },
        }).catch((error) => logBackendError(error, "POST /api/programs/[id]/sync-shopify: release claim"));
    }
});
