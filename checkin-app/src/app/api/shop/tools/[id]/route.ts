import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { logBackendError } from "@/lib/logger";
import { apiError } from "@/lib/api-response";
import { personActor, recordAudit } from "@/lib/auditActor";
import { invalidateKioskCertificationsCache } from "@/lib/getKioskCertifications";
import { isSafetyGuideUrl, SAFETY_GUIDE_URL_ERROR } from "@/lib/safetyGuide";

export const PATCH = withAuth(
    { roles: ['isSysadmin', 'isBoardMember'] },
    async (req, auth, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;
    const toolId = parseInt(id, 10);
    if (isNaN(toolId)) {
        return apiError("Invalid tool ID", 400);
    }

    try {
        const body = await req.json();
        const { name, safetyGuide } = body;
        if (safetyGuide && !isSafetyGuideUrl(safetyGuide)) {
            return apiError(SAFETY_GUIDE_URL_ERROR, 400);
        }

        const data: { name?: string; safetyGuide?: string | null } = {};
        if (name !== undefined) data.name = name;
        if (safetyGuide !== undefined) data.safetyGuide = safetyGuide || null;

        const tool = await prisma.$transaction(async (tx) => {
            const updated = await tx.tool.update({
                where: { id: toolId },
                data,
            });
            await recordAudit(tx, personActor(auth.user.id), {
                action: 'EDIT',
                tableName: 'Tool',
                affectedEntityId: toolId,
                newData: updated,
            });
            return updated;
        });

        invalidateKioskCertificationsCache();
        return NextResponse.json({ success: true, tool });
    } catch (error) {
        await logBackendError(error, "PATCH /api/shop/tools/[id]");
        return apiError("Failed to update tool", 500);
    }
});
