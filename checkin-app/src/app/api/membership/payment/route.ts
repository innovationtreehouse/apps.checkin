import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { householdLeadship } from "@/lib/household/leads";
import { ensurePaymentLinkForUser, PaymentError } from "@/lib/membership/payment";
import { apiError } from "@/lib/api-response";
import { paymentErrorResponse } from "@/lib/domainErrorResponse";

export const dynamic = "force-dynamic";

// GET /api/membership/payment — the caller's membership fee amount, Shopify checkout link and the finance contact address.
export const GET = withAuth({}, async (_req, auth) => {
    if (auth.type !== "session") return apiError("Unauthorized", 401);

    // Only a lead of the caller's own household sees the fee and checkout link.
    const household = await householdLeadship(auth.user.id);
    if (!household?.isLead) {
        return apiError("Forbidden: Only a household lead can view the membership fee", 403);
    }

    try {
        const [payment, settings] = await Promise.all([
            ensurePaymentLinkForUser(auth.user.id),
            prisma.boardSettings.findUnique({ where: { id: 1 }, select: { financeContactEmail: true } }),
        ]);
        return NextResponse.json({ ...payment, financeContactEmail: settings?.financeContactEmail?.trim() || null });
    } catch (error) {
        if (error instanceof PaymentError) {
            return paymentErrorResponse(error);
        }
        logger.error("Payment link error:", error);
        return apiError("Internal Server Error", 500);
    }
});
