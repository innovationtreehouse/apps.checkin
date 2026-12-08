import { handler, unauthorized } from "@/security/handler";
import { getMembershipNotifications } from "@/lib/membership/notifications";
import { getEmergencyContactNotifications } from "@/lib/emergencyContacts/notifications";

export const dynamic = "force-dynamic";

/**
 * GET /api/notifications — aggregated, role-relevant in-app notification counts for
 * the current user, namespaced by domain so new sources (events, shop, …) can be
 * added as sibling keys without changing the response shape or the client contract.
 *   { membership: { pendingReviews, blocked, openPaymentExceptions }, emergencyContacts: { householdsMissingValidContact } }
 */
export const GET = handler("GET /api/notifications", async ({ auth }) => {
    if (auth.type !== "session") throw unauthorized();
    const [membership, emergencyContacts] = await Promise.all([
        getMembershipNotifications(auth.user),
        getEmergencyContactNotifications(auth.user),
    ]);

    return { Notifications: { membership, emergencyContacts } };
});
