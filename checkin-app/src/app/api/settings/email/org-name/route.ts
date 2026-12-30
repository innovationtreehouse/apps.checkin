import { getOrg } from "@/lib/components/host";
import { handler } from "@/security/handler";

/** GET /api/settings/email/org-name — the org registry row's name, which the donor letter states while no name is set on Settings → Email. */
export const GET = handler("GET /api/settings/email/org-name", async () => {
    const { name } = await getOrg();
    return { Org: { name } };
});
