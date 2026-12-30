import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { ensurePaymentLinkForUser, PaymentError } from "@/lib/membership/payment";
import { handler, ApiResponseError, unauthorized } from "@/security/handler";

export const dynamic = "force-dynamic";

// GET /api/membership/payment — the caller's membership fee amount, Shopify checkout link and the finance contact address.
export const GET = handler("GET /api/membership/payment", async ({ auth }) => {
    if (auth.type !== "session") throw unauthorized();

    try {
        const [payment, settings] = await Promise.all([
            ensurePaymentLinkForUser(auth.user.id),
            prisma.boardSettings.findUnique({ where: { id: 1 }, select: { financeContactEmail: true } }),
        ]);
        return { MembershipPaymentLink: { ...payment, financeContactEmail: settings?.financeContactEmail?.trim() || null } };
    } catch (error) {
        if (error instanceof PaymentError) {
            throw new ApiResponseError(error.status, error.message, error.code);
        }
        logger.error("Payment link error:", error);
        await logBackendError(error, "GET /api/membership/payment");
        throw new ApiResponseError(500, "Internal Server Error");
    }
});
