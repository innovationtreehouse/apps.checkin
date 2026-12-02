import { ApiResponseError, handler } from "@/security/handler";

export const dynamic = "force-dynamic";

/**
 * POST /api/settings/membership/key-volunteer-version — refused. A new Key
 * Volunteer Agreement version is adopted on the agreement's card in membership
 * settings (POST /api/settings/membership/agreement-versions), which ties the
 * version to its file.
 */
export const POST = handler("POST /api/settings/membership/key-volunteer-version", async () => {
    throw new ApiResponseError(410, "Adopt a new version on the Key Volunteer Agreement card in membership settings instead.");
});
