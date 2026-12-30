import type { TrustedAdultError } from "@/lib/trusted-adult/service";

export const TRUSTED_ADULT_ERROR_STATUS: Record<TrustedAdultError["code"], number> = {
    not_found: 404,
    bad_input: 400,
    wrong_phase: 409,
    forbidden: 403,
    already_open: 409,
};
