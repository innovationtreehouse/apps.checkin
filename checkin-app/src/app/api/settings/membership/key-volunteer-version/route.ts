import { ApiResponseError, handler } from "@/security/handler";

export const dynamic = "force-dynamic";

/**
 * POST /api/settings/membership/key-volunteer-version — refused. Each Key
 * Volunteer Agreement version is an adopted file with its own minimum, so a bare
 * counter bump can no longer make a new version.
 */
export const POST = handler("POST /api/settings/membership/key-volunteer-version", async () => {
    throw new ApiResponseError(410, "A new Key Volunteer Agreement version is now adopted with its file, not by this button.");
});
