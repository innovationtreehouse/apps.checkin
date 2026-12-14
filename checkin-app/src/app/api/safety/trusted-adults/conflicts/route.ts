import { viewerConflicts } from "@/lib/trusted-adult/boardQueue";
import { handler, unauthorized } from "@/security/handler";

export const dynamic = "force-dynamic";

/** GET /api/safety/trusted-adults/conflicts — per link in the board's queue, whether the viewer may not decide it. */
export const GET = handler("GET /api/safety/trusted-adults/conflicts", async ({ auth }) => {
    if (auth.type !== "session") throw unauthorized();
    return { TrustedAdultViewerConflict: await viewerConflicts(auth.user.id) };
});
