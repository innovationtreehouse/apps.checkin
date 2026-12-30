import { NextResponse } from "next/server";
import { ServiceError } from "@checkin/component-kit";
import { logger, logBackendError } from "@/lib/logger";
import { withAuth } from "@/lib/auth";
import { beginRenewalForUser, RenewalError } from "@/lib/membership/renewal";
import { openRenewalForUser } from "@/lib/membership/leadRenewal";
import { apiError } from "@/lib/api-response";
import { renewalErrorResponse } from "@/lib/domainErrorResponse";

export const dynamic = "force-dynamic";

function asksToOpen(body: unknown): boolean {
    return typeof body === "object" && body !== null && "open" in body && body.open === true;
}

// POST /api/membership/renew — a household LEAD acts on the household's renewal:
// with `{ open: true }` opens it at PENDING_RENEWAL, otherwise confirms the open one
// (both lead gates live in the service). Response ships only the {id, kind, status}
// the UI reads — never the raw process row (internal-tier zoho/shopify ids and
// stage timestamps).
export const POST = withAuth({}, async (req, auth) => {
    try {
        const open = asksToOpen(await req.json().catch(() => null));
        const process = open ? await openRenewalForUser(auth.user.id) : await beginRenewalForUser(auth.user.id);
        return NextResponse.json({ process: { id: process.id, kind: process.kind, status: process.status } });
    } catch (error) {
        if (error instanceof RenewalError) {
            return renewalErrorResponse(error);
        }
        if (error instanceof ServiceError) {
            return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
        }
        logger.error("Renewal begin error:", error);
        await logBackendError(error, "POST /api/membership/renew");
        return apiError("Internal Server Error", 500);
    }
});
