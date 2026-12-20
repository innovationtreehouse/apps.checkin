import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { logBackendError } from "@/lib/logger";
import { apiError } from "@/lib/api-response";
import { personActor, recordAudit } from "@/lib/auditActor";
import { invalidateKioskCertificationsCache } from "@/lib/getKioskCertifications";
import { isSafetyGuideUrl, SAFETY_GUIDE_URL_ERROR } from "@/lib/safetyGuide";
import { isToolName, isToolNameTaken, TOOL_NAME_REQUIRED, TOOL_SELECT, toolNameFields, toolNameTakenResponse } from "@/lib/shop/toolName";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

// withAuth funnels the denied-household check (auth.ts) and rejects kiosk —
// a raw getServerSession would let a board-denied member keep reading shop data.
export const GET = withAuth({}, async () => {
    try {
        const tools = await prisma.tool.findMany({
            orderBy: { name: 'asc' },
            // The columns the tool lists read; a column added later stays out until selected here.
            select: {
                id: true,
                name: true,
                safetyGuide: true,
                _count: { select: { toolStatuses: true } },
            },
        });

        return NextResponse.json(tools);
    } catch (error) {
        await logBackendError(error, "GET /api/shop/tools");
        return apiError("Failed to fetch tools", 500);
    }
});

export const POST = withAuth({}, async (req, auth) => {
    const session = { user: auth.user };

    const isAuthorized = hasAnyRole(session.user, SYSADMIN_OR_BOARD);

    if (!isAuthorized) {
        return apiError("Forbidden: Only admins and board members can create tools", 403);
    }

    let name = "";
    try {
        const body = await req.json();
        const { safetyGuide } = body;

        if (!isToolName(body.name)) {
            return apiError(TOOL_NAME_REQUIRED, 400);
        }
        name = body.name;
        if (safetyGuide && !isSafetyGuideUrl(safetyGuide)) {
            return apiError(SAFETY_GUIDE_URL_ERROR, 400);
        }

        const newTool = await prisma.$transaction(async (tx) => {
            const tool = await tx.tool.create({
                data: {
                    ...toolNameFields(name),
                    safetyGuide: safetyGuide || null
                },
                select: TOOL_SELECT,
            });
            await recordAudit(tx, personActor(session.user.id), {
                action: 'CREATE',
                tableName: 'Tool',
                affectedEntityId: tool.id,
                newData: tool
            });
            return tool;
        });

        invalidateKioskCertificationsCache();
        return NextResponse.json({ success: true, tool: newTool });
    } catch (error: unknown) {
        if (isToolNameTaken(error)) return toolNameTakenResponse(prisma, name);
        await logBackendError(error, "POST /api/shop/tools");
        return apiError("Failed to create tool", 500);
    }
});
