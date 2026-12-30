import { NextRequest, NextResponse } from "next/server";
import { logger, logBackendError } from "@/lib/logger";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import { getKioskCertifications } from "@/lib/getKioskCertifications";
import { buildingLink } from "@/lib/kioskSeen";
import { seesCertificationGrid } from "@/lib/nav/sections/personal";

// Serves the participant roster for the tool-certification grid: id, the kiosk label
// (getKioskDisplayNames — never a whole last name, never an address), and tool certs. Same data class
// as /api/attendance. Admits a valid kiosk signature, or a session the grid's nav gate admits
// (seesCertificationGrid: sysadmin, Board, keyholder, or a certifier in an active member household). A plain member gets 403.
export const GET = withAuth(
    { allowKiosk: true },
    async (req: NextRequest, auth) => {
    if (auth.type === "session" && !seesCertificationGrid(auth.user, null)) {
        return apiError("Forbidden", 403);
    }
    try {
        const url = new URL(req.url);
        const limitToPresent = url.searchParams.get("limit_to_present") !== "false";
        const { participants, tools } = await getKioskCertifications({ limitToPresent });
        return NextResponse.json({ participants, tools, building: buildingLink() });
    } catch (error) {
        logger.error("Certifications fetch error:", error);
        await logBackendError(error, "GET /api/kioskdisplay/certifications");
        return apiError("Internal Server Error while fetching certifications.", 500);
    }
});
