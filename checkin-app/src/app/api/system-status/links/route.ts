import { expiredIntegrationErrors } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { handler } from "@/security/handler";

// Link Status data source: recent external-integration failures.
// Registry-governed (GET /api/system-status/links): admission anyRole
// sysadmin/board; envelope 'errors' (response key kept for the existing UI).
// IntegrationErrorLog is wholly internal tier — covered by the admin band.
export const GET = handler('GET /api/system-status/links', async () => {
    const errors = await prisma.integrationErrorLog.findMany({
        // The nightly run deletes these; until it does they stay off the list.
        where: { NOT: expiredIntegrationErrors() },
        // nulls:"first" — unresolved (resolvedAt null) sort first; PG default is NULLS LAST.
        orderBy: [{ resolvedAt: { sort: "asc", nulls: "first" } }, { timestamp: "desc" }],
        take: 200,
    });

    return { IntegrationErrorLog: errors };
});
