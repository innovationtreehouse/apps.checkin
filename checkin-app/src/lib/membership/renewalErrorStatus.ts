import type { RenewalError } from "@/lib/membership/renewal";

export const RENEWAL_ERROR_STATUS: Record<RenewalError["code"], number> = {
    not_found: 404,
    not_lead: 403,
    wrong_phase: 409,
    denied: 409,
    blocked: 409,
};
