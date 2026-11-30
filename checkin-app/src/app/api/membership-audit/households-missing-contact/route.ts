import { leadMembersWhere } from "@/lib/household/leads";
import prisma from "@/lib/prisma";
import { logBackendError } from "@/lib/logger";
import { handler, ApiResponseError } from "@/security/handler";
import { findHouseholdsMissingValidContact } from "@/lib/emergencyContacts/service";

export const dynamic = "force-dynamic";

/**
 * Active / in-intake households with no valid emergency contact, hydrated with
 * their leads so the Membership Audit view can show who to chase. The "missing
 * contact" predicate is owned by the emergency-contacts service — this route
 * only hydrates the ids it returns.
 */
export const GET = handler("GET /api/membership-audit/households-missing-contact", async () => {
    try {
        return { MissingContactHousehold: await missingContactHouseholds() };
    } catch (error) {
        await logBackendError(error, "GET /api/membership-audit/households-missing-contact");
        throw new ApiResponseError(500, "Internal Server Error");
    }
});

async function missingContactHouseholds() {
    const ids = await findHouseholdsMissingValidContact();
    if (ids.length === 0) return [];

    const households = await prisma.household.findMany({
        where: { id: { in: ids } },
        select: {
            id: true,
            name: true,
            householdMembers: {
                where: leadMembersWhere(),
                select: { id: true, name: true, phone: true, email: true },
            },
        },
        orderBy: { name: "asc" },
    });

    return households.map((h) => ({
        id: h.id,
        name: h.name,
        leads: h.householdMembers.map((p) => ({
            id: p.id,
            name: p.name,
            phone: p.phone,
            email: p.email,
        })),
    }));
}
