import { handler } from "@/security/handler";
import { listAgreementResign } from "@/lib/membership/agreementResign";

export const dynamic = "force-dynamic";

/**
 * GET /api/membership-audit/agreement-resign — the needs-to-re-sign list: member
 * households and adults whose membership signature is below the version a
 * "re-sign now" adoption set. The Board follows up in person; nothing is blocked.
 */
export const GET = handler("GET /api/membership-audit/agreement-resign", async () => {
    return { AgreementResignRow: await listAgreementResign() };
});
