import { ApiResponseError, badRequest, handler, unauthorized } from "@/security/handler";
import { AgreementAdoptionError, changeAgreementMinimum, listAgreementMinimumChanges, type MinimumChangeRequest } from "@/lib/membership/agreementAdoption";

export const dynamic = "force-dynamic";

const DOCUMENTS = new Set(["MEMBERSHIP", "KEY_VOLUNTEER"]);
const TIMINGS = new Set(["NEXT_RENEWAL", "NOW"]);

/** GET /api/settings/membership/agreement-minimum — every minimum change of both agreements. */
export const GET = handler("GET /api/settings/membership/agreement-minimum", async () => {
    return { AgreementMinimumChangeRow: await listAgreementMinimumChanges() };
});

/** Reads the minimum-change body, refusing anything outside its shape. */
function minimumChangeRequest(body: unknown): MinimumChangeRequest {
    if (typeof body !== "object" || body === null) throw badRequest("Invalid JSON");
    const { document, minimumVersion, resignTiming, note } = body as Record<string, unknown>;
    if (typeof document !== "string" || !DOCUMENTS.has(document)) throw badRequest("document must be MEMBERSHIP or KEY_VOLUNTEER");
    if (typeof minimumVersion !== "number") throw badRequest("minimumVersion is required");
    if (resignTiming != null && (typeof resignTiming !== "string" || !TIMINGS.has(resignTiming))) throw badRequest("resignTiming must be NEXT_RENEWAL or NOW");
    if (note != null && typeof note !== "string") throw badRequest("note must be text");
    return {
        document: document as MinimumChangeRequest["document"],
        minimumVersion,
        resignTiming: (resignTiming ?? null) as MinimumChangeRequest["resignTiming"],
        note: note ?? null,
    };
}

/**
 * POST /api/settings/membership/agreement-minimum — the Board changes an agreement's
 * minimum version without adopting a new file.
 */
export const POST = handler("POST /api/settings/membership/agreement-minimum", async ({ req, auth }) => {
    if (auth.type !== "session") throw unauthorized();
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        throw badRequest("Invalid JSON");
    }
    try {
        return { AgreementMinimumRaise: await changeAgreementMinimum(auth.user.id, minimumChangeRequest(body)) };
    } catch (error) {
        if (error instanceof AgreementAdoptionError) throw new ApiResponseError(error.status, error.message, error.code);
        throw error;
    }
});
