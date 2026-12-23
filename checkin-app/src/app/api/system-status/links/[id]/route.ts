import type { NextRequest } from "next/server";
import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { apiError, apiSuccess } from "@/lib/api-response";
import { isPrismaError } from "@/lib/prismaUniqueViolation";

// Mark an integration error resolved / unresolved.
export const PATCH = withAuth<{ params: Promise<{ id: string }> }>(
    { roles: ["isSysadmin", "isBoardMember"] },
    async (req: NextRequest, _auth, { params }) => {
        const { id } = await params;
        const errorId = parseInt(id, 10);
        if (isNaN(errorId)) {
            return apiError("Invalid id", 400);
        }

        try {
            const body = await req.json().catch(() => ({}));
            const resolved = body?.resolved !== false; // default: mark resolved

            const updated = await prisma.integrationErrorLog.update({
                where: { id: errorId },
                data: { resolvedAt: resolved ? new Date() : null },
            });

            return apiSuccess(updated);
        } catch (error) {
            if (isPrismaError(error, "P2025")) {
                return apiError("That integration error no longer exists. Reload the page.", 404);
            }
            logger.error("Failed to update integration error:", error);
            await logBackendError(error, "PATCH /api/system-status/links/[id]");
            return apiError("Couldn't update the integration error. Try again.", 500);
        }
    }
);
