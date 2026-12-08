import { ApiResponseError, badRequest, handler, unauthorized } from "@/security/handler";
import { adoptAgreementVersion, AgreementAdoptionError, listAgreementVersions, type AdoptionRequest } from "@/lib/membership/agreementAdoption";

export const dynamic = "force-dynamic";

const DOCUMENTS = new Set(["MEMBERSHIP", "KEY_VOLUNTEER"]);
const TIMINGS = new Set(["NEXT_RENEWAL", "NOW"]);

/** GET /api/settings/membership/agreement-versions — every adopted version of both agreements. */
export const GET = handler("GET /api/settings/membership/agreement-versions", async () => {
    return { AgreementVersion: await listAgreementVersions() };
});

/** Reads the adoption body, refusing anything outside its shape. */
function adoptionRequest(body: unknown): AdoptionRequest {
    if (typeof body !== "object" || body === null) throw badRequest("Invalid JSON");
    const { document, minimumVersion, resignTiming, note, sha256 } = body as Record<string, unknown>;
    if (typeof document !== "string" || !DOCUMENTS.has(document)) throw badRequest("document must be MEMBERSHIP or KEY_VOLUNTEER");
    if (typeof minimumVersion !== "number") throw badRequest("minimumVersion is required");
    if (resignTiming != null && (typeof resignTiming !== "string" || !TIMINGS.has(resignTiming))) throw badRequest("resignTiming must be NEXT_RENEWAL or NOW");
    if (note != null && typeof note !== "string") throw badRequest("note must be text");
    if (sha256 != null && typeof sha256 !== "string") throw badRequest("sha256 must be text");
    return {
        document: document as AdoptionRequest["document"],
        minimumVersion,
        resignTiming: (resignTiming ?? null) as AdoptionRequest["resignTiming"],
        note: note ?? null,
        sha256: sha256 ?? null,
    };
}

/**
 * POST /api/settings/membership/agreement-versions — the Board adopts an agreement's
 * next version. Without `sha256` it previews: reads the file at the version key and
 * returns its fingerprint, size and page count. With the previewed `sha256` it adopts.
 */
export const POST = handler("POST /api/settings/membership/agreement-versions", async ({ req, auth }) => {
    if (auth.type !== "session") throw unauthorized();
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        throw badRequest("Invalid JSON");
    }
    try {
        return { AgreementVersionAdoption: await adoptAgreementVersion(auth.user.id, adoptionRequest(body)) };
    } catch (error) {
        if (error instanceof AgreementAdoptionError) throw new ApiResponseError(error.status, error.message, error.code);
        throw error;
    }
});
