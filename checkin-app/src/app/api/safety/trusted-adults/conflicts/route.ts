import { parseBoardList, viewerConflicts } from "@/lib/trusted-adult/boardQueue";
import { badRequest, handler, unauthorized } from "@/security/handler";

export const dynamic = "force-dynamic";

/** GET /api/safety/trusted-adults/conflicts — per link in the board's queue, or its decided list with `?list=decided`, whether the viewer may not decide it. */
export const GET = handler("GET /api/safety/trusted-adults/conflicts", async ({ req, auth }) => {
    if (auth.type !== "session") throw unauthorized();
    const list = parseBoardList(new URL(req.url).searchParams.get("list"));
    if (!list) throw badRequest("Unknown list.");
    return { TrustedAdultViewerConflict: await viewerConflicts(auth.user.id, list) };
});
