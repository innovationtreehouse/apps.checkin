import { leadMembersWhere } from "@/lib/household/leads";
import prisma from "@/lib/prisma";
import { logBackendError } from "@/lib/logger";
import { handler, ApiResponseError } from "@/security/handler";
import { findHouseholdsMissingValidContact } from "@/lib/membership/householdsMissingContact";

export const dynamic = "force-dynamic";

/**
 * Households with no valid emergency contact, hydrated with their leads and why
 * each contact on file isn't valid, so the Membership Audit view can show who to
 * chase and what for. The "missing contact" predicate is owned by
 * lib/membership/householdsMissingContact.ts — this route only hydrates the ids it returns.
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
            emergencyContacts: {
                select: { id: true, name: true, phone: true, conflictParticipantId: true },
                orderBy: [{ priority: "asc" }, { id: "asc" }],
            },
        },
        orderBy: { name: "asc" },
    });

    const matchedIds = households.flatMap((h) => h.emergencyContacts.flatMap((c) => c.conflictParticipantId ?? []));
    const matched = await prisma.person.findMany({ where: { id: { in: matchedIds } }, select: { id: true, name: true } });
    const nameById = new Map(matched.map((p) => [p.id, p.name]));

    return households.map((h) => ({
        id: h.id,
        name: h.name,
        leads: h.householdMembers.map((p) => ({
            id: p.id,
            name: p.name,
            phone: p.phone,
            email: p.email,
        })),
        contacts: h.emergencyContacts.map((c) => ({
            id: c.id,
            name: c.name,
            isPhoneMissing: c.phone === "",
            memberName: c.conflictParticipantId === null
                ? null
                : nameById.get(c.conflictParticipantId) || c.name || `Person #${c.conflictParticipantId}`,
        })),
    }));
}
