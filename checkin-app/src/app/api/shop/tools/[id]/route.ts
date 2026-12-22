import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { logBackendError } from "@/lib/logger";
import { apiError } from "@/lib/api-response";
import { personActor, recordAudit } from "@/lib/auditActor";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { invalidateKioskCertificationsCache } from "@/lib/getKioskCertifications";
import { isSafetyGuideUrl, SAFETY_GUIDE_URL_ERROR } from "@/lib/safetyGuide";
import { isToolName, isToolNameTaken, TOOL_NAME_REQUIRED, TOOL_SELECT, TOOL_UNNAMED, toolNameFields, toolNameTakenResponse } from "@/lib/shop/toolName";

export const PATCH = withAuth(
    { roles: ['isSysadmin', 'isBoardMember'] },
    async (req, auth, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;
    const toolId = parseInt(id, 10);
    if (isNaN(toolId)) {
        return apiError("Invalid tool ID", 400);
    }

    let name = "";
    try {
        const body = await req.json();
        const { safetyGuide } = body;
        if (safetyGuide && !isSafetyGuideUrl(safetyGuide)) {
            return apiError(SAFETY_GUIDE_URL_ERROR, 400);
        }

        const data: { name?: string; nameKey?: string; safetyGuide?: string | null } = {};
        if (body.name !== undefined) {
            if (!isToolName(body.name)) return apiError(TOOL_NAME_REQUIRED, 400);
            name = body.name;
            Object.assign(data, toolNameFields(name));
        }
        if (safetyGuide !== undefined) data.safetyGuide = safetyGuide || null;

        const tool = await prisma.$transaction(async (tx) => {
            const old = await tx.tool.findUniqueOrThrow({ where: { id: toolId }, select: TOOL_SELECT });
            // The name check refuses any edit to a row whose stored name is blank.
            if (data.name === undefined && !isToolName(old.name)) return null;
            const updated = await tx.tool.update({
                where: { id: toolId },
                data,
                select: TOOL_SELECT,
            });
            await recordAudit(tx, personActor(auth.user.id), {
                action: 'EDIT',
                tableName: 'Tool',
                affectedEntityId: toolId,
                oldData: {
                    name: old.name,
                    ...(data.safetyGuide !== undefined && { safetyGuide: old.safetyGuide }),
                },
                newData: updated,
            });
            return updated;
        });
        if (!tool) return apiError(TOOL_UNNAMED, 400);

        invalidateKioskCertificationsCache();
        return NextResponse.json({ success: true, tool });
    } catch (error) {
        if (isToolNameTaken(error)) return toolNameTakenResponse(prisma, name);
        if (isPrismaError(error, "P2025")) return apiError("Tool not found", 404);
        await logBackendError(error, "PATCH /api/shop/tools/[id]");
        return apiError("Failed to update tool", 500);
    }
});
