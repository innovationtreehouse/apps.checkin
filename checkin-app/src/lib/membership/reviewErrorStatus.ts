import type { ReviewError } from "@/lib/membership/review";

export const REVIEW_ERROR_STATUS: Record<ReviewError["code"], number> = {
    not_reviewer: 403,
    not_found: 404,
    wrong_phase: 409,
    same_household_applicant: 403,
    same_household_reviewer: 403,
    already_attested: 409,
    not_undoable: 409,
    invalid_subject: 400,
    invalid_input: 400,
    shopify_unavailable: 503,
    held_step_unknown: 500,
};
