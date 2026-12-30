import type { ExternalError } from "@/lib/membership/external";

// 503 means contract signing isn't ready yet (Zoho secrets or the agreement PDF), so the applicant is told to check back.
export const EXTERNAL_ERROR_STATUS: Record<ExternalError["code"], number> = {
    not_configured: 503,
    agreement_unavailable: 503,
    not_found: 404,
    no_household: 404,
    not_lead: 403,
    wrong_phase: 409,
    signing_in_progress: 409,
};
